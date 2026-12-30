/* ══════════════════════════════════════════════════════════
   抖音 · 本地版（PC）
   数据：/api/*  ｜  视频：/media/<id>（Range）  ｜  补全：/api/dy/*
   ══════════════════════════════════════════════════════════ */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

const api = async (url, opt) => {
  let r;
  try {
    r = await fetch(url, opt);
  } catch (e) {
    // 连接被断开（服务没起、进程被重启、磁盘写满时后端崩掉）——fetch 只给一句
    // "Failed to fetch"，什么也看不出来。这里换成人能读懂的话。
    throw new Error('连不上本地服务（可能是服务没启动、刚重启过，或磁盘写满导致请求被断开）');
  }
  if (!r.ok) {
    // 后端兜底会把真实原因放在 error 字段（比如「磁盘空间不足…」），优先显示它
    let msg = '';
    try {
      const j = await r.json();
      msg = (j && (j.error || j.msg)) || '';
    } catch (e) { /* 不是 JSON 就算了 */ }
    throw new Error(msg || (url + ' -> ' + r.status));
  }
  return r.json();
};
const post = (url, body) =>
  api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });

const S = {
  mode: 'rec',          // rec | new | fav | history | search | author | watch
  page: 'grid',         // grid | authors
  // 「待更新」队列（追更）：油猴悬浮球「加入追更」塞进来的作者。
  // 首页胶囊上的数字就是它的长度，所以进首页时先拉一次（很轻，表最多几十行）。
  watch: [],
  list: [],
  idx: 0,
  total: 0,
  listErr: '',      // 列表/搜索最近一次加载失败原因（非空 = 显示错误态，不当成「库空了」）
  listSeq: 0,       // 请求序号：旧响应晚到时不许覆盖新页/新搜索结果
  q: '',
  // 搜索页用哪条路找：kw = 关键词（SQL 比标题/作者里的字，几十毫秒）
  //                    sem = 语义画面（Drecall CLIP 按画面内容找，1~4s、有长尾）
  // 两套结果不混：切过去就是另一份列表，卡片角标和头部说明也不同。
  searchMode: 'kw',
  // 语义搜索是两段式：第一轮结果先出来，这里挂着「要不要补第二枪」（由 loadSearch 设、
  // renderGrid 末尾消费，见 semRefresh）。null = 不用补。
  semJob: null,
  // 「识别画面」同一条纪律：第一轮只搜不建索引，索引落后才补第二枪（见 imgRefresh）。
  imgJob: null,
  author: '',
  loading: false,
  playing: false,
  muted: localStorage.getItem('muted') === '1',
  volume: Number(localStorage.getItem('vol') || 0.7),
  rate: Number(localStorage.getItem('rate') || 1),
  loop: localStorage.getItem('loop') !== '0',
  cleaned: false,
  // 播放页图文作品的切换方式：false = 现在的过渡算法（单段视频循环：淡出→定格→淡入；
  // 多段之间横向滑动），true = 直接切（单段视频硬循环、多段硬切下一段，无过渡）。
  // 记 localStorage；只影响播放页的图文轮播。
  imgCut: (() => { try { return localStorage.getItem('dylib_img_cut') === '1'; } catch (e) { return false; } })(),
  meTab: 'liked',       // liked | fav | follow（「我的」页面三个页签）
  // 点赞/收藏两本账分开：local = 本地库作品，dy = 抖音线上作品标记
  markScope: { liked: 'local', fav: 'local' },
  markTotals: { liked: { local: 0, dy: 0 }, fav: { local: 0, dy: 0 } },
  // 收藏夹（归档）：列表 + 当前选中的夹（'' = 全部，'0' = 未分类，数字 = 某个夹）
  collections: [], collUnfiled: { local: 0, dy: 0 }, collSel: { local: '', dy: '' },
  searchTab: 'all',     // all | video | author（搜索结果三个页签）
  // 画面识别的结果 token（非空 = 当前这一页是「识别画面」搜出来的，见 IMGQ）
  imgKey: '',
  authorTab: 'local',   // local | dy | img（作者页：本地作品 / 抖音线上作品 / 纯图）
  pureImgs: null,       // 「纯图」标签数据 {author, items[]}（不入库的孤立图片）
  pv: 0,                // 纯图大图查看器当前第几张（0 起）
  authorScope: 'all',   // all | mine | shared（作者页作品归属：全部 / 仅本号 / 共有）
  authorInfo: null,     // /api/author/info 的返回（作者页头部资料，独立于作品列表）
  authorMark: '',       // '' | liked | fav（作者页作品列表：已点赞 / 已收藏过滤）
  authorColl: '',       // 作者页已收藏过滤里的收藏夹（'' 全部 / '0' 未分类 / 数字）
  // 作者页「筛选」面板的条件（全部空 = 不筛）。切换作者时清空，见 goAuthor。
  authorF: { kw: '', dg: '', age: '', arch: '', mb: '', aw: '',
             dfrom: '', dto: '', alb: '', seen: '', alt: '', nt: '' },
  authorFname: '',      // 作者页作品区：按文件名搜索（输入即筛，独立于筛选面板的 kw）
  authorRoot: '',       // 作者页作品区：按数据源根目录（videos.root）下拉筛选（'' = 全部）
  afOpen: false,        // 筛选面板是否展开（重画头部时保持）
  authorFocus: '',      // 从搜索结果 / 播放页进作者主页时要定位的作品 id（滚到那张卡并闪一下）
  sigHistView: '',      // 作者页正在查看的历史签名文本（'' = 当前签名；只切换显示、不改库）
  // 作者主页「钉住头部」：开启后 #gridHead 吸顶（sticky），滚动只滚作品列表、上面资料不滚走。
  // 全局偏好，记 localStorage（dylib_author_pin）；只在作者页生效。
  authorPin: (() => { try { return localStorage.getItem('dylib_author_pin') === '1'; } catch (e) { return false; } })(),
  dyw: null,            // 抖音线上作品列表的翻页状态
  playList: null,       // 正在播的线上作品（抖音作品页点开时才有；null = 播本地 S.list）
  dyImg: 0,             // 图文作品的当前页
  openSegIdx: 0,        // 从大屏「单独视频段」进播放页：打开所属图文后直接跳到的素材下标（用一次就清）
  // 从大屏进播放页：起止点游标当前作用的面板条目 key（普通条目=视频 id；同视频多片段=<基础条目>~cN）
  wallEntry: '',
  wallEntryPin: '',     // 非空 = 固定用这个条目 key（片段副本打开的是基础作品，不能按 curItem.id 覆盖）
  search: null,         // /api/search 的返回
  // 找同源作者（Drecall 文件夹级比对）的面板状态
  same: null,           // {author, dir, min_score, min_files, data, loading, err}
  meData: null,
  follow: [],
  modalAuthor: '',
  batchId: '',
  batchTimer: 0,
  saving: 0,
  // 首页「批量移档」多选：null = 没开；Set<作品id / 纯图绝对路径> = 正在选
  // （作品页签：作品 id；纯图页签：图片绝对路径，见 pickPure / pickTab）
  pick: null,
  pickAuthor: '',   // 这批勾选是在哪个作者名下做的；切号就作废（否则 A 的勾选会跟到 B 页）
  pickTab: '',      // 这批勾选是在哪个页签做的（local / img）；切页签就作废
  pkArchBusy: false,  // 「一键归档」正在跑（防连点）
  // 大屏面板：S.wall = /api/wall 的 {panels:[...]}，S.wallSel = 当前选中的面板 id
  wall: null,
  wallSel: (() => { try { return Number(localStorage.getItem('dylib_wall_sel') || 0) || 0; } catch (e) { return 0; } })(),
  // 列表卡片鼠标悬浮即播（/api/dlcfg 的 hover_play）
  hoverPlay: true,
  // 列表悬浮预览默认出声（/api/dlcfg 的 hover_sound）：默认静音，点播放/喇叭后记住
  hoverSound: false,
  // 大屏：鼠标悬浮格子自动开声（/api/dlcfg 的 wall_hover_sound）
  wallHoverSound: true,
};

const el = {};
bindEls();

function bindEls() {
  [
    'app', 'q', 'qClear', 'qGo', 'qWrap', 'qImg', 'qFile', 'dyPill', 'dyDot', 'dyPillTxt', 'sideLogo',
    'stTotal', 'stAuthor', 'stFav',
    'viewGrid', 'viewAuthors', 'viewCfg', 'viewWall', 'gridHead', 'grid', 'gridEmpty', 'gridRetry', 'more', 'btnMore',
    'followGrid', 'sAuthors',
    'wallTabs', 'wallNew', 'wallLays', 'wallPlayAll', 'wallFull', 'wallHoverSound', 'wallPush', 'wallMemSize',
    'wallTip', 'wallStage', 'wallLib', 'wallEmpty',
    'pWall', 'wallSheetMask', 'wallSheet', 'wallSheetSub', 'wallSheetPick', 'wallSheetX', 'wallSheetList',
    'wallSheetNewName', 'wallSheetNew',
    'cfgTotal', 'cfgList', 'cfgAdd', 'cfgSave', 'cfgScan', 'cfgScanFull', 'cfgPrune',
    'cfgScanState', 'cfgProg', 'cfgProgFill', 'cfgProgTxt',
    'cfgArchRoot', 'cfgArchScan', 'cfgArchSave', 'cfgArchState',
    'cfgDlQ', 'cfgDlMerge', 'cfgDlSave', 'cfgDlState', 'cfgTimeSrc',
    'cfgDelNoConfirm', 'cfgDelSave', 'cfgDelState', 'cfgHoverPlay', 'cfgHoverSound', 'cfgPlaySave', 'cfgPlayState',
    'authorsTotal', 'authorGrid', 'more2', 'btnMoreAuthors', 'btnFetchMissing', 'btnRepair', 'btnReparse',
    'alBar', 'alKw', 'alSort', 'alFilter', 'alFilterPop',
    'fillChannel', 'fillGap', 'btnReview',
    'reviewModal', 'reviewCount', 'reviewList', 'reviewRunLogin', 'reviewRunVisitor',
    'reviewClear', 'reviewGapHint',
    'linkModal', 'lAuthor', 'lId', 'lHome', 'lErr', 'lSave', 'lStatus',
    'editModal', 'eAuthor', 'eNick', 'eDy', 'eNewId', 'eIp', 'eCity', 'eAge', 'eGender', 'eClear',
    'eFans', 'eLikes', 'eSig', 'eErr', 'eSave', 'eSaveLocal', 'eRename', 'eLink', 'eHome', 'eHomeGo', 'eNf', 'eNote',
    'batchBar', 'bbTxt', 'bbFill', 'btnBatchStop', 'btnProbe',
    'viewPlay', 'pBlur', 'video', 'cue', 'toast', 'pClose', 'pQ', 'pQGo',
    'pureView', 'pvImg', 'pvName', 'pvIdx', 'pvClose', 'pvPrev', 'pvNext',
    'zoomView', 'zvImg', 'zvVid', 'zvIdx', 'zvKind', 'zvPick', 'zvClose', 'zvPrev', 'zvNext',
    'zvTip', 'zvStage',
    'likeBurst', 'pImg', 'pImgTrack', 'pImgPrev', 'pImgNext', 'pImgIdx',
    'pSlide', 'pPeek', 'pPeekImg', 'pPeekInfo', 'pAudio', 'ahBg',
    'pStage', 'pFlower', 'pAuthor', 'ava', 'pFollow', 'pLike', 'likeNum',
    'pFav', 'favNum', 'pShare', 'pDisc', 'pDl', 'dlNum', 'pDel', 'pOpenFolder', 'pMatOrd',
    'pDm', 'pDmOn',
    'dmSet', 'dmSetX', 'dmSetOn', 'dmSetOp', 'dmSetOpV', 'dmSetArea', 'dmSetFont', 'dmSetScale', 'dmSetSpeed',
    'pTrans', 'transTxt', 'transModal', 'tmSrc', 'tmTargets', 'tmList', 'tmNote',
    'tmDmSet', 'tmDmInfo', 'tmDmList',
    'matOrdModal', 'moGrid', 'moCount', 'moSum', 'moSave',
    'pLocalLike', 'pLocalFav', 'favMenu', 'favCaret', 'favCaret2',
    'pNick', 'pDate', 'pTitle', 'pMore', 'pFname', 'pFpath', 'pSize', 'pChipSearch', 'pChipTxt', 'pChipFile', 'pInfo', 'pRail',
    'pBar', 'pTrack', 'buf', 'fill', 'dot', 'tip', 'pSegs', 'pSel', 'pTrimA', 'pTrimB', 'pTrimTip',
    'pTrimTxt', 'pTrimPrev', 'pTrimSegN', 'pTrimNext', 'pTrimAdd', 'pTrimDel',
    'btnPlay', 'iPlay', 'iPause', 'tCur', 'tDur', 'pVolWrap', 'pMute',
    'iVol', 'iVolOff',
    'vMenu', 'vVal', 'vTrack', 'vFill', 'vDot',
    'pLoop', 'pImgCut', 'pImgCutTxt', 'pClear', 'pQuality', 'qTxt', 'qMenu', 'pRate', 'rateTxt', 'sMenu', 'pFull',
    'modal', 'mAva', 'mName', 'mSub', 'mKw', 'mSearch', 'mStatus', 'mCands', 'mRate', 'mOpenDy',
    'askModal', 'askTitle', 'askBody', 'askYes', 'askNo',
    'cropModal', 'cropStage', 'cropImg', 'cropRect', 'cropHint', 'cropSize', 'cropReset', 'cropGo',
    'sameModal', 'sameTitle', 'sameHd', 'sameBody',
    // 🔴 别和「图文挑素材」弹窗里的 #pkAll/#pkNone 重名：getElementById 只拿第一个，
    //    以前浮条这两个按钮拿到的是挑素材弹窗里那两个隐藏按钮 → 浮条上点了没反应，
    //    而挑素材弹窗的「全选/全不选」反被绑成了浮条的逻辑（2026-11-29 用户报）
    'pickBar', 'pkN', 'pkUnit', 'pkDrag', 'pkSelAll', 'pkSelNone', 'pkArch', 'pkMove', 'pkSend', 'pkLink', 'pkTop', 'pkBot',
    'pkDel', 'pkCancel',
    'moveModal', 'mvTo', 'mvSug', 'mvOk', 'mvHint', 'mvFrom',
    // 自定义排序：拖拽导航条 / 右键菜单 / 右下角首尾跳转 / 撤销条
    'pinDropTop', 'pinDropBot', 'pinMenu', 'jump', 'undoTip', 'undoTxt', 'undoGo', 'undoJump',
    'authorDrawer', 'adTop', 'adWorks',
  ].forEach((k) => (el[k] = document.getElementById(k)));
  el.navs = $$('.nav-item');
  el.segs = $$('.seg-btn');
  el.modalBg = $$('[data-close]');
  el.editBg = $$('[data-eclose]');
}

/* ───────────── 工具 ───────────── */
/* 通用确认弹窗（替代 window.confirm）。
   为什么不用 confirm：Chrome 只要对这个站点勾过一次「阻止此页面创建更多对话框」，
   confirm 就会**直接返回 false 且不弹框**，点删除看着就像"没反应"（2026-11-19 踩到）。
   自绘弹窗永远弹得出来，还能把删除清单按行排好。返回 Promise<boolean>。 */
let askResolve = null;
function askConfirm(opts) {
  const o = typeof opts === 'string' ? { text: opts } : (opts || {});
  return new Promise((resolve) => {
    if (askResolve) { const r0 = askResolve; askResolve = null; r0(false); }
    el.askTitle.textContent = o.title || '确认';
    el.askBody.textContent = o.text || '';
    el.askYes.textContent = o.ok || '确定';
    // 默认按「危险操作」画红（删除类都该醒目），显式 danger:false 才用普通色
    el.askYes.className = 'ask-btn ' + (o.danger === false ? 'primary' : 'danger');
    el.askModal.hidden = false;
    askResolve = resolve;
    setTimeout(() => { try { el.askYes.focus(); } catch (e) {} }, 30);
  });
}
function askClose(ok) {
  if (!el.askModal || el.askModal.hidden) return;
  el.askModal.hidden = true;
  const r = askResolve;
  askResolve = null;
  if (r) r(!!ok);
}
if (el.askModal) {
  el.askNo.onclick = () => askClose(false);
  el.askYes.onclick = () => askClose(true);
  el.askModal.addEventListener('click', (e) => {
    if (e.target.closest('[data-askcancel]')) askClose(false);
  });
  document.addEventListener('keydown', (e) => {
    if (!el.askModal || el.askModal.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); askClose(false); }
  }, true);
}

/* ───────────── Esc 统一出口（最上层先关） ─────────────
   以前只有个别弹窗各自绑了 Esc：人工补全 / 加关联账号 / 待细查 / 补全资料 / 批量移档…
   按 Esc 没反应，输入框里按 Esc 还会被「正在打字」的判断直接吞掉。
   现在由这个捕获阶段的总入口按「谁在最上面先关谁」的顺序处理，关掉就拦下事件，
   后面零散的旧处理器（还留着做兜底）就不会再跑第二遍。 */
function escPageBack() {
  // 列表页按 Esc「返回前面的页面」：历史里有上一条就退回去（浏览器 popstate →
  // applyRoute 会把搜索结果快照 / 滚动位置原样铺回来）；本身是落地页（直接粘地址
  // 打开、没有上一条）时，搜索页退回推荐（替换当前条目），其它页不动。
  const st = history.state || {};
  if (!st.root && history.length > 1) {
    history.back();
    return true;
  }
  if (S.mode === 'search') {
    el.q.value = '';
    el.qClear.hidden = true;
    goMode('rec', { nav: 'replace' });
    return true;
  }
  return false;
}

function escCloseTop() {
  const vis = (n) => !!(n && !n.hidden);
  // 1) 最顶层：确认框 / 图片放大层 / 纯图大图 / 右键菜单 / 拖拽落点 / 投给·关联面板
  if (vis(el.askModal)) { askClose(false); return true; }
  if (vis(el.zoomView)) { zvClose(); return true; }
  if (vis(el.pureView)) { pvClose(); return true; }
  if (vis(el.pinMenu)) { closePinMenu(); return true; }
  if (mvCap) { mvZoneOff(); return true; }
  if (vis(document.getElementById('mvSendPanel'))) { mvSendClose(); return true; }
  // 2) 各种弹窗：加关联账号（可叠在人工补全上，先关它）→ 人工补全 → 裁剪 → 移档 →
  //    同源作者 → 挑素材 → 补全资料 → 待细查 → 加入面板 → 作者侧栏 → 播放页菜单
  // 弹幕设置面板（弹在播放页/转码面板之上）→ 先于它们关掉
  if (vis(el.dmSet)) { dmSetClose(); return true; }
  if (vis(el.transModal)) { trClose(); return true; }
  if (vis(el.linkModal)) { el.linkModal.hidden = true; return true; }
  if (vis(el.editModal)) { el.editModal.hidden = true; return true; }
  if (vis(el.cropModal)) { closeImgqCrop(); return true; }
  if (vis(el.moveModal)) { mvClose(); return true; }
  if (vis(el.sameModal)) { sameClose(); return true; }
  if (vis(el.matOrdModal)) { el.matOrdModal.hidden = true; pkStopPreviews(); return true; }
  if (vis(document.getElementById('pickModal'))) {
    document.getElementById('pickModal').hidden = true;
    pkStopPreviews();
    return true;
  }
  if (vis(el.modal)) { closeModal(); return true; }
  if (vis(el.reviewModal)) { closeReview(); return true; }
  if (vis(el.wallSheetMask)) { wallSheetClose(); return true; }
  if (vis(el.authorDrawer)) { closeAuthorDrawer(); return true; }
  if (vis(el.favMenu)) { closeFavMenu(); return true; }
  if (vis(el.qMenu)) { closeQMenu(); return true; }
  if (vis(el.sMenu)) { closeSMenu(); return true; }
  if (vis(el.vMenu)) { closeVMenu(); return true; }
  if (vis(document.getElementById('sigHistPop'))) { closeSigHist(); return true; }
  if (vis(el.alFilterPop)) {
    el.alFilterPop.hidden = true;
    if (el.alFilter) el.alFilter.classList.remove('open');
    return true;
  }
  // 3) 搜索框里的 Esc：搜索页 = 返回上一页（下面统一处理）；别的页 = 清掉输入并退出
  if (document.activeElement === el.q && S.mode !== 'search') {
    if (el.q.value) { el.q.value = ''; el.qClear.hidden = true; }
    el.q.blur();
    return true;
  }
  // 4) 播放页：输入框里先退出输入；否则关闭播放页（回到进来前的列表）
  if (S.playing) {
    if (document.activeElement === el.pQ) { el.pQ.blur(); return true; }
    closePlay();
    return true;
  }
  // 5) 列表页：搜索页 / 作者主页按 Esc = 返回上一页；多选中先退出多选
  if (S.mode === 'search') {
    if (document.activeElement === el.q) el.q.blur();
    return escPageBack();
  }
  if (S.mode === 'author') {
    if (S.pick) { exitPick(); return true; }
    return escPageBack();
  }
  if (S.pick) { exitPick(); return true; }
  return false;
}

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' && e.key !== 'Esc') return;
  if (e.isComposing) return;            // 中文输入法候选取消，不算关窗
  if (escCloseTop()) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const pad2 = (n) => String(n).padStart(2, '0');
const clock = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`;
};

const fans = (n) => {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
};

const bigNum = (n, dash = '—') => (Number(n) > 0 ? fans(n) : dash);

const dayOf = (ts) => {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
};

const avaURL = (it) =>
  '/avatar/' + encodeURIComponent((it && (it.author || it.nickname)) || '?') +
  '.svg?v=' + ((it && it.profile_at) || 0);

const showName = (it) => (it && (it.nickname || it.author)) || '未知作者';

/* 标题：有真文案就用文案；只是文件名/作者名兜底的，就把文件名完整显示出来 */
const nk = (s) => (s || '').toLowerCase().replace(/[\s_.\-]/g, '');
const titleOf = (it) => {
  if (!it) return '';
  const t = (it.title || '').trim();
  if (!t) return it.name || '';
  const n = nk(t);
  if (n && (n === nk(it.author) || n === nk(it.douyin) || n === nk(it.nickname))) {
    return it.name || t;
  }
  return t;
};
/* 播放器当前在放哪一条：侧栏打开时走侧栏那位作者的作品（单作者顺序）；
   否则线上作品走 S.playList、本地走 S.list。playListNow 是函数声明（提升），
   它真正读的 adNavOn / adList 只在模块初始化完成后才被访问。 */
const curItem = () => playListNow()[playIdx()] || {};
const plen = () => playListNow().length;
/* 播放队列里的当前下标：侧栏开着走它自己的 adIdx，否则走上层的 S.idx。
   侧栏切视频只动 adIdx，S.idx（上层搜索/喜欢列表的当前位置）一律不碰。 */
function playIdx() { return adNavOn ? adIdx : S.idx; }
/* 抖音号 vs 数字 ID：文件名最左边的数字是 ID，不是抖音号（抖音号看 unique_id） */

const kwOf = (a) => {
  const s = String(a || '').trim().replace(/[\(（]\d+[\)）]\s*$/, '').trim();
  if (!s) return '';
  if (/^[A-Za-z0-9_.\-]{3,30}$/.test(s)) return s;
  const m = s.match(/(?<!\d)\d{6,}(?!\d)/g);
  return m ? m.sort((x, y) => y.length - x.length)[0] : s.slice(0, 40);
};

const MODE_TITLE = {
  rec: '推荐', new: '最新', fav: '我的收藏', history: '观看历史',
  search: '搜索结果', author: '作者主页', me: '我的', liked: '我的点赞',
  follow: '我的关注', watch: '待更新', wall: '大屏',
};

/* ── 列表排序方式（自定义拖拽 / 时间 / 默认），按列表记，localStorage 持久 ── */
let SORTS = {};
try { SORTS = JSON.parse(localStorage.getItem('dylib_sort') || '{}') || {}; } catch (e) { SORTS = {}; }
/* 点赞/收藏默认按「标记那一刻」排（fav/liked.ts，后端 sort=time）；
   别的列表保持老行为 = 自定义拖拽序。 */
const SORT_DEF = { fav: 'time', liked: 'time' };
function sortOf(kind) { return SORTS[kind] || SORT_DEF[kind] || 'custom'; }
function setSort(kind, v) {
  SORTS[kind] = v;
  try { localStorage.setItem('dylib_sort', JSON.stringify(SORTS)); } catch (e) {}
}
/* ── 排序方向：每个排序项记住自己的方向，再点当前项就翻转 ──
   key = kind|排序值；默认 desc（老行为 = 单向降序）。asc 即用户说的「倒序」。 */
let SORTDIR = {};
try { SORTDIR = JSON.parse(localStorage.getItem('dylib_sortdir') || '{}') || {}; } catch (e) { SORTDIR = {}; }
function dirOf(kind, v) { return SORTDIR[kind + '|' + v] === 'asc' ? 'asc' : 'desc'; }
function setDir(kind, v, d) {
  SORTDIR[kind + '|' + v] = d;
  try { localStorage.setItem('dylib_sortdir', JSON.stringify(SORTDIR)); } catch (e) {}
}
function flipDir(kind, v) {
  const d = dirOf(kind, v) === 'asc' ? 'desc' : 'asc';
  setDir(kind, v, d);
  return d;
}
/* 播放页右侧作者侧栏的作品列表：与主页本地作品共用同一份 videos 排序配置
   （排序值存 dylib_sort 的 videos 键、方向存 dylib_sortdir 的 videos|值 键）。
   主页改成什么排序/方向，侧栏打开就沿用什么——两边始终同步。选项也与主页一致。 */
function adSort() { return sortOf('videos'); }
const AD_SORT_OPTS = [['custom', '自定义排序'], ['time', '按时间'], ['digg', '按点赞'], ['default', '默认排序']];
function adSortHTML() { return sortDDWrap('videos', AD_SORT_OPTS, 'ad-sort', '', adSort(), true); }

/* 排序下拉的统一外壳：可见的「当前项 + 方向箭头」按钮 + 选项菜单；
   底下仍保留一个隐藏的原生 <select class="sort-sel"> 作状态载体 —— 老探针
   （check14 / check16 / rec_filter_probe）靠它的 .value 和 onchange() 驱动，别删。 */
function sortDDWrap(kind, opts, selCls, selId, curOverride, omitSelect) {
  const cur = curOverride != null ? curOverride : sortOf(kind);
  const dir = dirOf(kind, cur);
  const label = (opts.find((o) => o[0] === cur) || opts[0])[1];
  const sel = omitSelect ? '' :
    `<select class="${selCls} sort-shadow" data-sort="${kind}"${selId ? ` id="${selId}"` : ''} hidden>
      ${opts.map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${l}</option>`).join('')}
    </select>`;
  return `<div class="sort-dd" data-sort="${kind}"${omitSelect ? ' data-al="1"' : ''}>
    <button type="button" class="sort-dd-trig" title="点开选排序；再点当前项＝倒序">
      <span class="sort-dd-lb">${label}</span>
      <svg class="i sort-dd-arrow"><use href="#i-${dir === 'asc' ? 'up' : 'down'}"/></svg>
    </button>
    <div class="sort-dd-menu" hidden>
      ${opts.map(([v, l]) => `<button type="button" class="sort-dd-opt${v === cur ? ' on' : ''}" data-v="${v}"><span>${l}</span><svg class="i"><use href="#i-${dirOf(kind, v) === 'asc' ? 'up' : 'down'}"/></svg></button>`).join('')}
    </div>${sel}
  </div>`;
}

function sortSelHTML(kind) {
  // 点赞/收藏的「时间」是标记那一刻，文案说清楚，免得跟作品发布时间搞混
  const timeLabel = kind === 'fav' ? '按收藏时间'
    : (kind === 'liked' ? '按点赞时间' : '按时间');
  const opts = [['custom', '自定义排序'], ['time', timeLabel]];
  // 「按点赞」只给本地作品列表（赞数来自文件名元数据块，下载那一刻的快照）
  if (kind === 'videos' || kind === 'search') opts.push(['digg', '按点赞']);
  opts.push(['default', '默认排序']);
  return sortDDWrap(kind, opts, 'sort-sel', '');
}

/* 推荐 / 最新 的排序下拉：推荐默认按 rnd 随机打散（老行为），最新本来就按时间。
   别的列表有自己的「自定义排序」口径，不走这里。 */
function listSortHTML(mode) {
  const opts = mode === 'rec'
    ? [['custom', '推荐顺序'], ['time', '按时间'], ['digg', '按点赞']]
    : [['time', '按时间'], ['digg', '按点赞']];
  return sortDDWrap(mode, opts, 'sort-sel', '');
}

/* ── 「列表时间」取哪个：文件名里的发布时间 / 文件属性时间 ──
   纯前端开关（localStorage 记着），关掉就是完全老行为 —— 文件本身一个字节都不动。
   默认**开**（文件名里有发布时间就显示它，没有的自动回落文件属性时间）；
   打开时排序也换成同一基准（后端 tsrc=name）。 */
let TSRC = 'name';
try { if (localStorage.getItem('dylib_tsrc') === 'file') TSRC = 'file'; } catch (e) {}
function setNameTime(on) {
  TSRC = on ? 'name' : 'file';
  try { localStorage.setItem('dylib_tsrc', TSRC); } catch (e) {}
}
/* 一个视频「该显示的时间」：开了开关且文件名里有发布时间才用它 */
function itime(it) {
  if (!it) return 0;
  const n = Number(it.ntime) || 0;
  return (TSRC === 'name' && n > 0) ? n : (it.mtime || 0);
}

/* 点赞/收藏页（含「我的」里的两个子页签）卡片上显示的是**标记那一刻**
   （后端 mark_ts = fav/liked.ts），跟默认排序基准一致；其它列表照旧走 itime。
   以前这里显示作品发布时间，排的是收藏时间，看着就是「时间乱序」。 */
function markModeOf() { return S.mode === 'me' ? S.meTab : S.mode; }
function isMarkPage() {
  const m = markModeOf();
  return m === 'fav' || m === 'liked';
}
function cardTime(it) {
  const t = Number(it && it.mark_ts) || 0;
  return (isMarkPage() && t > 0) ? t : itime(it);
}
function cardTimeTip(it) {
  const t = Number(it && it.mark_ts) || 0;
  if (!isMarkPage() || t <= 0) return '';
  return (markModeOf() === 'fav' ? '收藏时间 ' : '点赞时间 ') + dayOf(t);
}

/* 播放页左下角的文件大小：本地文件才有，0/缺失就别显示那一行 */
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n <= 0) return '';
  if (n < 1024) return String(n) + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1).replace(/\.0$/, '') + ' MB';
  return (n / 1073741824).toFixed(2).replace(/\.0+$/, '') + ' GB';
}

/* 播放页「删除」要不要弹确认框（服务端配置 del_no_confirm，boot 时拉一次，
   进配置页也会刷新）。默认 false = 要确认 —— 删东西默认谨慎。 */
let DEL_NO_CONFIRM = false;
/* 页面上所有排序下拉框统一在这绑（每次 renderGrid 后调用一次）。
   注意跳过作者页的 #ahMark/#ahColl —— 它们只是复用了 sort-sel 的样式，
   逻辑在 bindHero 里；以前被这里的排序 handler 覆盖，选完「已点赞」
   一刷新就变回「全部」（2026-11-15 用户报的筛选失效就是这个）。 */
function bindSortSel() {
  $$('select.sort-sel').forEach((sel) => {
    // 跳过作者页的 #ahMark/#ahColl/#ahRoot —— 它们只是复用了 sort-sel 的样式，
    // 逻辑在 bindHero / bindAuthorFilter 里；被这里的排序 handler 覆盖会失效。
    if (sel.id === 'ahMark' || sel.id === 'ahColl' || sel.id === 'ahRoot') return;
    // 隐藏 select 只作状态载体：它的 onchange 仍驱动重载（老探针靠这个入口）。
    sel.onchange = async () => {
      const kind = sel.dataset.sort;
      setSort(kind, sel.value);
      await reloadBySort(kind);
    };
  });
  // 可见下拉：点触发器展开；点当前项＝翻方向，点别的项＝换排序（方向沿用该项记着的）
  $$('.sort-dd').forEach((dd) => {
    const kind = dd.dataset.sort;
    const sel = $('select.sort-sel', dd);
    const trig = $('.sort-dd-trig', dd);
    const menu = $('.sort-dd-menu', dd);
    if (!sel || !trig || !menu) return;
    trig.onclick = (e) => {
      e.stopPropagation();
      const open = menu.hidden;
      $$('.sort-dd-menu').forEach((m) => { m.hidden = true; });
      menu.hidden = !open;
    };
    $$('.sort-dd-opt', menu).forEach((opt) => {
      opt.onclick = async (e) => {
        e.stopPropagation();
        const v = opt.dataset.v;
        menu.hidden = true;
        if (v === sortOf(kind)) flipDir(kind, v);   // 再点当前项：倒序
        else setSort(kind, v);                      // 换排序项：方向用该项上次记的（默认 desc）
        sel.value = v;                              // 同步隐藏 select（探针/状态载体）
        trig.querySelector('.sort-dd-lb').textContent = opt.querySelector('span').textContent;
        trig.querySelector('use').setAttribute('href', '#i-' + (dirOf(kind, v) === 'asc' ? 'up' : 'down'));
        await reloadBySort(kind);
      };
    });
  });
}

/* 排序改变后按列表类型重载：关注列表单独一套数据源，其余走 loadList */
async function reloadBySort(kind) {
  if (kind === 'follow') {
    if (S.mode === 'me' && S.meTab === 'follow') { await loadFollow(); renderGrid(); }
    return;
  }
  await loadList(true);
  renderGrid();
}

/* ───────────── 列表 ───────────── */
async function loadList(reset = true) {
  // 每次加载（含翻页/切页/改筛选）都领一个新号；旧请求晚回来时直接丢弃，
  // 否则快速切页会被先发后到的响应覆盖（2026-12-05）
  const seq = ++S.listSeq;
  S.loading = true;
  // 播放页就地删除会把条目从 S.list 里摘掉，但后端分页 offset 是按「已经取过多少条」算的：
  // 少算这一条会让下一页从错误的位置开始（重复/漏）。用 deletedN 补偿。
  const offset = reset ? 0 : S.list.length + (S.deletedN || 0);
  try {
    let items = [], total = 0;
    if (S.mode === 'history') {
      const d = await api('/api/history?limit=200');
      items = d.items || [];
      total = d.total || items.length;
    } else {
      const realMode = S.mode === 'me' ? (S.meTab === 'follow' ? 'fav' : S.meTab) : S.mode;
      const p = new URLSearchParams({ mode: realMode, limit: '60', offset: String(offset) });
      if (S.mode === 'search') p.set('q', S.q);
      if (S.mode === 'author') {
        p.set('author', S.author);
        // 同人异号的作品归属筛选（全部 / 仅本号 / 共有）
        p.set('scope', S.authorScope || 'all');
        // 作品列表的已点赞 / 已收藏过滤（收藏还能再按收藏夹筛）
        if (S.authorTab === 'local' && S.authorMark) {
          p.set('mark', S.authorMark);
          if (S.authorMark === 'fav') p.set('coll', S.authorColl || '');
        }
        // 「筛选」面板的条件：只带非空的，空 = 不筛
        const af = S.authorF || {};
        AF_KEYS.forEach((k) => { if (af[k]) p.set(k, af[k]); });
        // 作品区的「搜文件名」和「根目录」下拉（空 = 不筛）
        if ((S.authorFname || '').trim()) p.set('fname', S.authorFname.trim());
        if (S.authorRoot) p.set('root', S.authorRoot);
      }
      // 推荐 / 最新：同一套条件筛选（后端 q_items 里这些条件不依赖 mode），
      // 推荐页另外认 sort（推荐顺序 = random / 按时间 / 按点赞）
      if (S.mode === 'rec' || S.mode === 'new') {
        const rf = S.recF || {};
        AF_KEYS.forEach((k) => { if (rf[k]) p.set(k, rf[k]); });
        p.set('sort', sortOf(S.mode));
        p.set('dir', dirOf(S.mode, sortOf(S.mode)));
      }
      if (realMode === 'liked' || realMode === 'fav') {
        p.set('sort', sortOf(realMode));
        p.set('dir', dirOf(realMode, sortOf(realMode)));
        // 本地作品 / 抖音作品两本账，「我的」页和点赞/收藏页共用同一个子页签状态
        const sc = S.markScope[realMode] || 'local';
        p.set('scope', sc);
        // 收藏夹筛选（点赞页没有收藏夹，只对收藏生效）
        if (realMode === 'fav') p.set('coll', S.collSel[sc] || '');
      } else if (S.mode === 'author' && S.authorTab === 'local') {
        p.set('sort', sortOf('videos'));
        p.set('dir', dirOf('videos', sortOf('videos')));
      }
      // 时间用发布（文件名里的）时，排序基准也要跟着换，否则分页按文件时间切、显示按发布时间，顺序会乱
      if (TSRC === 'name') p.set('tsrc', 'name');
      const d = await api('/api/items?' + p.toString());
      if (realMode === 'liked' || realMode === 'fav') {
        S.markTotals[realMode] = { local: d.local_total || 0, dy: d.dy_total || 0 };
      }
      items = d.items || [];
      total = d.total || 0;
    }
    if (seq !== S.listSeq) return;   // 旧请求：新页面/新筛选已经发出，这结果作废
    S.listErr = '';
    // 重拉第一页时**不能无脑把 S.idx 清零**：归档完成后的自动刷新就发生在播放页里，
    // 清零后画面还停在第 N 条、curItem() 却变回第 0 条 —— 接着点「归档」发出去的是第一条的
    // 作品 id，后端按 id 判重，于是提示「刚下过 / 已在库里」，看起来就是「下的还是上一个视频」。
    // 正在播放：按作品 id 把位置对齐回来（列表顺序可能变了，播放位置不能动）；
    // 不在播放：老行为，回第一条。
    // 侧栏期间 curItem() 是侧栏当前项，不能拿它去对齐上层列表；用上层自己在播那条
    const keepId = (reset && S.playing)
      ? ((adNavOn ? (S.playList || S.list)[S.idx] : curItem()) || {}).id : null;
    const keepIdx = S.idx;
    S.list = reset ? items : S.list.concat(items);
    S.total = total;
    if (reset) {
      S.deletedN = 0;
      // 侧栏期间 S.idx 归上层自己管（同源时由 adSyncUpperIdx 按 id 定位），别用侧栏项去改它
      if (adNavOn) {
        /* 保持上层 S.idx 原样：侧栏导航与上层列表重拉互不干扰 */
      } else if (keepId != null && keepId !== '') {
        const L = S.playList || S.list;
        const j = L.findIndex((x) => String(x.id) === String(keepId));
        S.idx = j >= 0 ? j : Math.min(keepIdx, Math.max(0, L.length - 1));
      } else {
        S.idx = 0;
      }
    }
  } catch (e) {
    if (seq !== S.listSeq) return;
    console.error(e);
    // 保留内存里的列表，但界面走「加载失败 + 重试」空态：
    // 以前这里直接 S.list=[]，服务重启/断网都被画成「这里还没有内容」
    S.listErr = (e && e.message) || '加载失败';
  } finally {
    S.loading = false;
  }
}

/* ───────────── 视图切换 ───────────── */
function showPage(which) {
  S.page = which;
  el.viewGrid.hidden = which !== 'grid';
  el.viewAuthors.hidden = which !== 'authors';
  el.viewCfg.hidden = which !== 'cfg';
  if (el.viewWall) el.viewWall.hidden = which !== 'wall';
  // 大屏页隐藏顶部「搜索框」那一整行（搜索/双列单列/连接抖音都与大屏无关）
  document.body.classList.toggle('wall-mode', which === 'wall');
  if (el.jump && which !== 'grid') el.jump.hidden = true;   // 首尾跳转只属于列表页
  if (which !== 'wall') wallStopAll();    // 离开大屏：停掉所有格子、释放解码器
}

function setSeg(v) {
  el.segs.forEach((b) => b.classList.toggle('is-on', b.dataset.view === v));
}

/* 双列/单列切换是推荐页专属（对齐抖音原站）：其它页面整组藏起来 */
function updateSeg() {
  const seg = el.segs.length && el.segs[0].parentElement;
  if (seg) seg.hidden = S.mode !== 'rec';
}

function setNav(mode) {
  el.navs.forEach((b) => b.classList.toggle('is-on', b.dataset.mode === mode));
}

/* ───────── 后退/前进：还原列表与滚动位置 ─────────
   滚动发生在 .page 元素上（.page{overflow-y:auto}），不是 window。
   回退时若重新拉第一页：列表先缩到 60 条 → scrollTop 被浏览器钳下来，
   表现出来就是「整页重刷 + 回到顶部」。这里按页面状态存一份
   「列表数组 + scrollTop」，回退时直接还原，不请求、不闪。
   list 存的是**引用**：播放页里删掉的条目 splice 的是同一个数组，
   还原后天然一致；点赞/收藏这类原地改字段也一样。 */
const PAGE_CACHE = new Map();
const PAGE_CACHE_MAX = 20;
let RESTORE_LOCK = false;      // 还原期间别把「正在还原的 0 位置」再存回缓存

/* 影响列表内容的状态拼成一个 key：换作者/换页签/改筛选/改排序都不能复用旧缓存。
   **只取当前模式相关的字段** —— S.author / S.q 这些在别的页面上是上一页的残留，
   一起拼进来会让「推荐页」的 key 随「刚看过的作者」漂移，回退必然打不中。 */
function listStateKey() {
  const bits = [S.mode || '', TSRC || ''];
  if (S.mode === 'rec' || S.mode === 'new') bits.push(sortOf(S.mode), dirOf(S.mode, sortOf(S.mode)));
  if (S.mode === 'author') {
    bits.push('videos', sortOf('videos'), dirOf('videos', sortOf('videos')));
    const af = S.authorF || {};
    bits.push(S.author || '', S.authorTab || '', S.authorScope || '',
              S.authorMark || '', S.authorColl || '',
              S.authorFname || '', S.authorRoot || '',
              AF_KEYS.map((k) => af[k] || '').join(','));
  } else if (S.mode === 'search') {
    // searchMode 也要进 key：关键词和语义是两份完全不同的结果，
    // 不带它的话前进/后退会把「语义那批」铺回关键词页
    bits.push(S.q || '', S.searchTab || '', S.imgKey || '', S.imgKey ? '' : (S.searchMode || 'kw'));
  } else if (S.mode === 'liked' || S.mode === 'fav' || S.mode === 'me') {
    const rm = S.mode === 'me' ? (S.meTab === 'follow' ? 'fav' : S.meTab) : S.mode;
    bits.push(S.meTab || '', sortOf(rm) || '', dirOf(rm, sortOf(rm)),
              (S.markScope && S.markScope[rm]) || '', (S.collSel && S.collSel[rm]) || '');
  }
  return bits.join('|');
}

/* 这些页面才铺 #grid 列表；作者页的抖音/纯图页签、关注列表各有自己的数据源，不参与 */
function listCacheable() {
  if (!S.list || !S.list.length) return false;
  if (S.mode === 'authors' || S.mode === 'cfg' || S.mode === 'wall') return false;
  if (S.mode === 'author' && S.authorTab !== 'local') return false;
  if (S.mode === 'me' && S.meTab === 'follow') return false;
  if (S.mode === 'search' && (!S.search || S.searchTab === 'author')) return false;
  return true;
}

function savePageState() {
  if (landing || RESTORE_LOCK || !listCacheable()) return;
  const key = listStateKey();
  const topNow = el.viewGrid ? el.viewGrid.scrollTop : 0;
  // 回退时「正要离开的页」有可能就是要还原的那一页（刷新后按后退最典型）：
  // 此刻列表是刚渲染的、scrollTop=0，存进去等于把要还原的位置抹掉 —— 沿用旧快照的位置
  const prev = routeFromHistory ? PAGE_CACHE.get(key) : null;
  PAGE_CACHE.set(key, {
    list: S.list, total: S.total || 0, idx: S.idx || 0, deletedN: S.deletedN || 0,
    top: (prev && !topNow) ? (prev.top || 0) : topNow,
    page: pageKeyOf(currentHash()), bits: stateBits(),
    // 搜索页只带回列表是不够的：语义那条的标题 / 说明条 / 耗时都挂在 S.search.sem 上，
    // 不一起存，回退时头部会挂着上一次关键词搜索的样子（卡片却是语义那批）。
    sem: (S.mode === 'search' && S.search && S.search.sem)
      ? { ms: S.search.sem.ms || 0, n: S.search.sem.n || 0,
          unmatched: S.search.sem.unmatched || 0, q: S.search.sem.q || '',
          idx: S.search.sem.idx || null, engine_ms: S.search.sem.engine_ms || 0,
          // 两段式的第二枪结果也带上：回退过来时「补进 N 条」那条小字还在，
          // 不用再补一次（restoreList 不会重发请求，S.semJob 也不会被设）
          scanned: S.search.sem.scanned || 0, idx2: S.search.sem.idx2 || null,
          // 翻页指针：total = 候选池全集，next = 下一页从池里第几条切
          total: S.search.sem.total || 0, next: S.search.sem.next || 0,
          has_more: !!S.search.sem.has_more }
      : null,
  });
  // 只留最近若干页，别把整库列表攒在内存里
  while (PAGE_CACHE.size > PAGE_CACHE_MAX) {
    PAGE_CACHE.delete(PAGE_CACHE.keys().next().value);
  }
  persistSoon();
}

/* ── 刷新（F5）之后也要能还原 ────────────────────────────────
   PAGE_CACHE 活在内存里，刷一下就没了：刷新完再按后退，上一级列表只能重新拉
   第一页 —— 于是「整页重刷 + 回顶部」。把最近几个列表页快照落 sessionStorage
   （只留最近 4 个，超过配额就只留 2 个），boot 时灌回内存缓存，后退照样命中。
   sessionStorage 随标签页存活，复制标签不会串，关掉就清，正合适。 */
const PC_STORE = 'dylib.pagecache.v1';
const AL_STORE = 'dylib.alcache.v1';
const PC_KEEP = 4;

/* 进历史时要还原的「筛选状态」：排序 / 时间基准存在 localStorage，不用管 */
function stateBits() {
  return {
    authorScope: S.authorScope, authorMark: S.authorMark, authorColl: S.authorColl,
    authorFname: S.authorFname || '', authorRoot: S.authorRoot || '',
    authorF: Object.assign({}, S.authorF || {}),
    recF: Object.assign({}, S.recF || {}),
    q: S.q, searchTab: S.searchTab, meTab: S.meTab, imgKey: S.imgKey || '',
    markScope: Object.assign({}, S.markScope || {}),
    collSel: Object.assign({}, S.collSel || {}),
  };
}
function applyBits(b) {
  if (!b) return;
  if (b.authorScope) S.authorScope = b.authorScope;
  if (b.authorMark != null) S.authorMark = b.authorMark;
  if (b.authorColl != null) S.authorColl = b.authorColl;
  if (b.authorFname != null) S.authorFname = b.authorFname;
  if (b.authorRoot != null) S.authorRoot = b.authorRoot;
  if (b.authorF) S.authorF = Object.assign({}, AF_DEF, b.authorF);
  if (b.recF) S.recF = Object.assign({}, AF_DEF, b.recF);
  if (b.q != null) S.q = b.q;
  if (b.imgKey != null) S.imgKey = b.imgKey;
  if (b.searchTab) S.searchTab = b.searchTab;
  if (b.meTab) S.meTab = b.meTab;
  if (b.markScope) S.markScope = Object.assign({ liked: 'local', fav: 'local' }, b.markScope);
  if (b.collSel) S.collSel = Object.assign({ local: '', dy: '' }, b.collSel);
}

let persistTimer = 0;
function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistCaches, 400);
}
function dumpCache(map, key, keep) {
  const arr = [];
  const it = [...map.entries()].slice(-keep);
  for (let i = it.length - 1; i >= 0; i--) arr.push(Object.assign({ key: it[i][0] }, it[i][1]));
  try {
    const txt = JSON.stringify(arr);
    sessionStorage.setItem(key, txt);
  } catch (e) {
    // 配额不够：砍一半再来一次，还不行就放弃（功能降级，不能报错）
    try {
      const half = arr.slice(0, Math.max(1, Math.ceil(arr.length / 2)));
      sessionStorage.setItem(key, JSON.stringify(half));
    } catch (e2) { try { sessionStorage.removeItem(key); } catch (e3) {} }
  }
}
function persistCaches() {
  clearTimeout(persistTimer);
  persistTimer = 0;
  dumpCache(PAGE_CACHE, PC_STORE, PC_KEEP);
  dumpCache(AL_CACHE, AL_STORE, 3);
}
function hydrateCaches() {
  try {
    const arr = JSON.parse(sessionStorage.getItem(PC_STORE) || '[]');
    arr.forEach((s) => {
      if (s && s.key && (s.list || []).length) {
        PAGE_CACHE.set(s.key, {
          list: s.list, total: s.total || 0, idx: s.idx || 0, deletedN: s.deletedN || 0,
          top: s.top || 0, page: s.page || '', bits: s.bits || null, sem: s.sem || null,
        });
      }
    });
  } catch (e) {}
  try {
    const arr = JSON.parse(sessionStorage.getItem(AL_STORE) || '[]');
    arr.forEach((s) => {
      if (s && s.key != null && (s.cache || []).length) AL_CACHE.set(s.key, s);
    });
  } catch (e) {}
}

/* 刷新前后退的一级：内存里没有，就从刷新前的快照里按「同一个页面」认领，
   顺手把筛选状态放回去 —— 否则 key 对不上（筛选/排序条件在刷新时丢了），
   还原照样打不中，白存。 */
function adoptSnapshot(pageKey) {
  let best = null;
  PAGE_CACHE.forEach((v) => {
    if (v.page === pageKey && (!best || v.list.length > best.list.length)) best = v;
  });
  if (!best) return null;
  applyBits(best.bits);
  const k2 = listStateKey();
  PAGE_CACHE.set(k2, best);
  return best;
}

/* 只在「浏览器前进/后退」时命中缓存；点导航进别的页面一律走网络 */
function restoreList(key) {
  if (!routeFromHistory) return null;
  const hit = PAGE_CACHE.get(key) || adoptSnapshot(pageKeyOf(currentHash()));
  if (!hit || !(hit.list || []).length) return null;
  S.list = hit.list;
  S.total = hit.total;
  S.idx = hit.idx;
  S.deletedN = hit.deletedN;
  // 语义搜画面：列表回来了，头部的「语义搜画面 / 耗时 / 另有 N 个不在库」也要跟着回来，
  // 作者页签则按这批结果重新归堆（不额外存，命中条目里已经带 author / sim）。
  if (S.mode === 'search' && hit.sem) {
    const au = imgAuthors(S.list);
    const total = Math.max(Number(hit.sem.total) || 0, S.list.length);
    S.search = { videos: S.list, authors: au,
                 counts: { videos: total, authors: au.length },
                 sem: hit.sem };
    S.total = total;
  }
  return hit;
}

function restoreScroll(top) {
  if (!top) { RESTORE_LOCK = false; return; }
  const put = () => { if (el.viewGrid) el.viewGrid.scrollTop = top; };
  RESTORE_LOCK = true;
  put();
  // 布局要等一帧才算完；作者页头部资料是异步回来的，再兜两次
  requestAnimationFrame(() => { put(); requestAnimationFrame(put); });
  setTimeout(put, 120);
  setTimeout(() => { put(); RESTORE_LOCK = false; }, 420);
}

async function goMode(mode, opts = {}) {
  savePageState();          // 离开当前列表前先记下位置（此时 S.mode 还是旧页面）
  saveAuthorsState();       // 作者列表页同理
  hvHide();                 // 收掉悬浮预览播放器（换页时别留着它继续响）
  S.listSeq++;              // 离开这一页：之前发出的列表/搜索结果一律作废
  S.listErr = '';           // 新页面先清掉上一页的失败态
  S.mode = mode;
  presencePing();           // 离开作者页 → author 为空，后端把这标签页的登记撤掉
  // 只有 goAuthor 会带「要定位的作品」；走路由恢复/切别的页一律清掉，避免幽灵定位
  S.authorFocus = '';
  S.sigHistView = '';
  if (typeof closeSigHist === 'function') closeSigHist();
  // 首页头部那颗「待更新 N」需要有数字：有缓存就不重复请求（加/删队列时会刷新）
  if (mode === 'rec' || mode === 'new') loadWatch();
  if (mode === 'rec') setSeg('grid');
  updateSeg();
  setNav(mode);
  if (mode === 'authors') {
    showPage('authors');
    // 后退回作者列表：过滤条件没变就直接用缓存重画，并把滚动位置放回去
    const alHit = routeFromHistory ? AL_CACHE.get(alQuery() || '') : null;
    if (alHit && (alHit.cache || []).length) {
      RESTORE_LOCK = true;
      authorCache = alHit.cache;
      authorOffset = alHit.offset;
      el.authorGrid.innerHTML = authorCache.map(authorCardHTML).join('');
      el.authorsTotal.textContent = alHit.totalText;
      el.more2.hidden = alHit.moreHidden;
      const put = () => { el.viewAuthors.scrollTop = alHit.top; };
      put();
      requestAnimationFrame(() => { put(); requestAnimationFrame(put); });
      setTimeout(() => { put(); RESTORE_LOCK = false; }, 200);
      refreshRepairBtn();
      loadReview();
      queueAhBg();
      syncHash(opts.nav);
      return;
    }
    await showAuthors(true);
    queueAhBg();          // 离开作者页：背景图那一层要收掉
    syncHash(opts.nav);
    return;
  }
  if (mode === 'watch') {
    // 「待更新」：追更队列，点一项就开本地主页 + 线上主页，然后自己从队列里消失
    // 列表不是作品：清掉上一页的 S.list/S.total，否则「加载更多」会按旧数字冒出来
    S.list = [];
    S.total = 0;
    showPage('grid');
    await loadWatch(true);
    renderGrid();
    queueAhBg();
    syncHash(opts.nav);
    return;
  }
  if (mode === 'cfg') {
    showPage('cfg');
    renderCfg();
    queueAhBg();
    syncHash(opts.nav);
    return;
  }
  if (mode === 'wall') {
    // 「大屏」：自定义面板，无缝拼接多路同时播放。列表数据独立（S.wall），不走 S.list
    S.list = [];
    S.total = 0;
    showPage('wall');
    queueAhBg();
    try {
      await loadWall(true);
    } catch (e) {
      S.wall = S.wall || { ok: true, panels: [] };
      toast('读取大屏面板失败：' + String((e && e.message) || e));
    }
    if (S.mode === 'wall' && S.page === 'wall') renderWall();
    syncHash(opts.nav);
    return;
  }
  if (mode === 'search') {
    S.q = opts.q != null ? opts.q : S.q;
    S.searchTab = opts.tab || 'all';
    // 找的方式：只有地址栏（&m=sem）或显式传 m 时才改；从输入框搜进来的保持原样
    // （在语义模式下改词再回车，还是按语义找 —— 否则每改一个字就被踢回关键词）。
    if (opts.m) S.searchMode = opts.m === 'sem' ? 'sem' : 'kw';
    // 画面识别：地址里带 img token；普通关键词搜索一律清掉（否则还会铺回上一次的图搜结果）
    if (opts.img !== undefined) {
      S.imgKey = opts.img || '';
      if (S.imgKey) {
        // 图搜页没有「关键词 / 语义」这组切换，别把上一次的语义态带进来
        S.searchMode = 'kw';
        // 图 + 文综合查询：关键词要留着（它参与了检索，搜索框也得显示回来）。
        // 这里不清 S.q，具体用哪个词由结果数据决定（见 goMode 里的 imgKey 加载分支）。
        // 三个页签：综合（作者 + 视频）/ 视频 / 作者，默认综合
        if (!['all', 'video', 'author'].includes(S.searchTab)) S.searchTab = 'all';
      }
    } else if (opts.q != null) S.imgKey = '';
  }
  if (mode === 'author') {
    // 头部资料跟着号走：清掉旧的，独立重取（列表空了也照常显示）；
    // 换了人（不在当前同人异号组里）才把归属筛选复位 —— 组内换号（前进/后退）
    // 要保持「仅本号」这些选项，换主页才清
    const nextAuthor = opts.author || S.author;
    if (nextAuthor !== S.author && !samePersonGroup(nextAuthor)) S.authorScope = 'all';
    S.author = opts.author || S.author;
    S.authorTab = opts.tab === 'dy' || opts.tab === 'img' ? opts.tab : 'local';
    S.authorInfo = null;
    S.authorMark = '';
    S.authorColl = '';
    loadAuthorInfo();
    // 油猴从抖音主页跳过来（#/author/<号>?same=1）：等作者页铺好再开同源面板，
    // 否则弹窗里的「进主页」会跟首屏的 loadList 抢同一套状态
    if (opts.same) setTimeout(() => {
      if (S.mode === 'author' && S.author === (opts.author || S.author)) sameOpen(S.author);
    }, 350);
  }
  showPage('grid');
  if (mode === 'liked' || mode === 'fav') {
    // 子页签上的「本地作品 n / 抖音作品 m」两笔数来自 /api/me
    try { S.meData = await api('/api/me'); } catch (e) {}
    const dm = S.meData || {};
    S.markTotals.liked = { local: dm.liked || 0, dy: dm.liked_dy || 0 };
    S.markTotals.fav = { local: dm.fav || 0, dy: dm.fav_dy || 0 };
    if (mode === 'fav') await loadCollections();
  }
  if (mode === 'me') {
    S.meTab = opts.tab || 'liked';
    S.follow = [];
    try { S.meData = await api('/api/me'); } catch (e) { S.meData = null; }
    if (S.meTab === 'follow') {
      await loadFollow();
      renderGrid();
      syncHash(opts.nav);
      return;
    }
    if (S.meTab === 'fav') await loadCollections();
  }
  if (mode === 'search') {
    // 「识别画面」的结果不在后端搜索接口里，是点按钮那一下算好、按 token 存着的
    // （地址栏只带 token，刷新后照样能铺回来）。没有这份数据 = 过期了。
    if (S.imgKey) {
      let q = IMGQ.get(S.imgKey);
      if (!q) {
        // 多半是油猴脚本在 douyin.com 页面上点「识别画面」搜完跳过来的：这次结果
        // 不在这台浏览器的 sessionStorage 里，得回服务端按 token 取。
        q = await fetchFrameResult(S.imgKey);
        if (q) { IMGQ.set(S.imgKey, q); imgqSave(); }
      }
      if (q) {
        // 命中的作品按作者归堆：作者页签要的是「这个号里有几条像这幅画面」，
        // 不是 60 条零散卡片 —— 同一个人命中 8 条只该出现一行。
        const au = imgAuthors(q.items);
        S.search = {
          videos: q.items, authors: au,
          counts: { videos: q.items.length, authors: au.length }, img: q,
        };
        S.list = q.items;
        S.total = q.items.length;
        // 页签可能来自地址栏（刷新 / 后退回作者那一栏），没写就默认「综合」
        if (!['all', 'video', 'author'].includes(S.searchTab)) S.searchTab = 'all';
        S.q = q.q || '';               // 图 + 文：关键词还原到搜索框和地址栏
        S.idx = 0;
        el.gridEmpty.hidden = true;
        if (el.viewGrid) el.viewGrid.scrollTop = 0;
        // 两段式：第一轮只搜不建索引，索引落后（有新归档还没进向量库）才补第二枪。
        // 挂在 S.imgJob 上、由 renderGrid 末尾踢 —— 那一刻第一屏才画完，卡片在 DOM 里
        if (q.need_refresh && q.stok) S.imgJob = { key: S.imgKey };
        renderGrid();
        syncHash(opts.nav);
        return;
      }
      S.imgKey = '';
      toast('这次画面识别的结果已经过期，重新点一次「识别画面」');
    }
    const sk = listStateKey();
    const sHit = restoreList(sk);          // 后退回搜索结果：直接铺回上次那批，不再请求
    if (sHit) {
      RESTORE_LOCK = true;
      renderGrid();
      syncHash(opts.nav);
      restoreScroll(sHit.top);
      return;
    }
    await loadSearch();
    renderGrid();
    syncHash(opts.nav);
    return;
  }
  // 后退/前进回这一页：列表和滚动位置都还在缓存里就直接还原（不重新拉第一页）
  const ck = listStateKey();
  const hit = restoreList(ck);
  if (hit) {
    RESTORE_LOCK = true;
    renderGrid();
    syncHash(opts.nav);
    restoreScroll(hit.top);
    return;
  }
  // 正常进新页面：从顶部开始（否则会带着上一页的滚动位置进新列表）
  if (el.viewGrid) el.viewGrid.scrollTop = 0;
  await loadList(true);
  renderGrid();
  syncHash(opts.nav);
  if (S.mode === 'author' && S.authorTab === 'dy') loadDyWorks(true);
  if (S.mode === 'author' && S.authorTab === 'img') loadPureImgs(false);
}

/* ───────────── 地址栏：刷新/分享后停在原地 ───────────── */
// 路由状态：lastPageKey 记「上一次同步的页面」，landing = 首次落地不写历史，
// routeFromHistory = 正在按前进/后退恢复（期间一律 replace，绝不再 push）
let lastPageKey = null;
let landing = true;
let routeFromHistory = false;
// 落地前浏览器给的那条条目的 state：判断「刷新前是不是停在播放页」用（刷新会保留 state）
let bootState = null;
try { bootState = history.state; } catch (e) {}

/* ── 回退协调器 ─────────────────────────────────────────────
   「进播放页」时会 push 一条 #/v/id，关播放页时要把这条退掉，而 history.back()
   是**异步落地**的（popstate 要等下一轮事件循环）。落地之前只要有人写地址栏，
   历史就会坏掉，用户看到的就是「同一个页面多记录」：

   · 用 replaceState 顶掉播放页那条 → 新地址可能和上一条历史完全一样。
     例：推荐页看视频 → 点侧栏「推荐」/ 点 logo / 作者页视频里点同一个作者，
     于是历史里出现两条 #/rec，后退一次 hash 没变、onHistoryNav 直接 return，
     要连按好几次才动（2026-11-20 反馈）。
   · 关播放页（back 还在飞）+ 立刻点下一条视频 → 新 push 落在旧条目上，
     back 落地又把新页面顶掉，等于白点一次。

   所以：自己发的回退在飞（pendBack>0）期间，一律不写地址栏，只记下「想去哪」
   （want）；pop 落地时把这条改写成最新目标，再从 after 里执行真正的跳转。
   ───────────────────────────────────────────────────────── */
const NAVQ = { pendBack: 0, want: '', after: [] };
let backTimer = 0;

// 每条历史都打上 pk（页面标识）+ play（这条是「进播放页」推的），
// 判断「要不要 push」只看当前条目自带的 pk，不靠内存里的 lastPageKey —— 后者
// 一旦和浏览器真实条目对不上，就会凭空多推一条同样的页面。
/* 每条历史的 state：pk（页面标识）+ play（这条是「进播放页」推的）+ root（落地那一条）。
   isReplace=true 时沿用「本条是不是根」——根条目的标记不能传给新条目，
   否则后面所有条目都被当成根，关播放页就不 back 了（历史里立刻出现重复页）。 */
function stOf(key, h, isReplace) {
  const cur = (isReplace ? (history.state || {}) : {});
  const st = { nav: 1, pk: key };
  if (/^#\/v\//.test(h)) st.play = 1;
  if (cur.root) { st.root = 1; delete st.play; }
  return st;
}
function entryPk() {
  const st = history.state;
  if (st && st.pk) return st.pk;
  return pageKeyOf(location.hash);
}

/* 发一次「退掉当前条目」的回退，落地后执行 fn（可省） */
function goBack(fn) {
  if (fn) NAVQ.after.push(fn);
  if (NAVQ.pendBack) return;    // 已经有一条在飞，别 back 两次（会多退一级）
  NAVQ.pendBack++;
  clearTimeout(backTimer);
  // 兜底：历史里压根没有上一条（比如直接粘 #/v/id 打开）时 back() 不会发 popstate，
  // 不收尾的话后面的导航全被卡住
  backTimer = setTimeout(() => {
    if (!NAVQ.pendBack) return;
    NAVQ.pendBack = 0;
    settleNav();
  }, 250);
  history.back();
}

/* pop 落地（或兜底超时）后的收尾：把「这期间用户想去的地方」写进去，再执行排队的跳转 */
function settleNav() {
  const want = NAVQ.want;
  NAVQ.want = '';
  if (want && location.hash !== want) {
    const key = pageKeyOf(want);
    // 注意这里多数情况要 **push**：pop 已经落在「要保留的那一页」上（关掉视频后
    // 退到作者页/列表页），把这一条 replace 成新播放页就等于把它吃掉 —— 再按一次
    // 后退会越过它。只有页面没变（比如兜底超时，指针压根没动）才就地改写。
    if (key === entryPk()) history.replaceState(stOf(key, want, true), '', want);
    else history.pushState(stOf(key, want), '', want);
    lastPageKey = key;
  }
  const q = NAVQ.after.splice(0, NAVQ.after.length);
  q.forEach((fn) => { try { fn(); } catch (e) { console.error('[nav]', e); } });
}

function currentHash() {
  const cur = curItem();
  if (S.playing && (!S.playList || S.wallPlay) && cur.id) {
    return '#/v/' + encodeURIComponent(cur.id);
  }
  if (S.mode === 'author') {
    return '#/author/' + encodeURIComponent(S.author || '') +
      (S.authorTab === 'local' ? '' : '?tab=' + S.authorTab);
  }
  if (S.mode === 'search') {
    return '#/search?q=' + encodeURIComponent(S.q || '') + '&tab=' + (S.searchTab || 'all') +
      (S.imgKey ? '&img=' + encodeURIComponent(S.imgKey)
                : (S.searchMode === 'sem' ? '&m=sem' : ''));
  }
  if (S.mode === 'me') return '#/me/' + (S.meTab || 'liked');
  return '#/' + (S.mode || 'rec');
}

function syncHash(nav) {
  const h = currentHash();
  const key = pageKeyOf(h);
  // 按前进/后退恢复时，地址栏已经由浏览器设成目标值了，这里什么都不写：
  // 一写就可能把「要去的地址」覆盖掉（比如中途 closePlay 会把 hash 改回上一页）。
  if (routeFromHistory) { lastPageKey = key; return; }
  // 自己发的回退还在飞：先记下想去哪，等 pop 落地由 settleNav 一次写完
  if (NAVQ.pendBack) { NAVQ.want = h; lastPageKey = key; return; }
  if (landing) {
    if (location.hash !== h || !(history.state && history.state.pk)) {
      const st = { nav: 1, pk: key };
      if (bootState && bootState.play) {
        // 刷新前就停在播放页：背后有列表条目，保留 play，Esc 才能退回去
        st.play = 1;
      } else {
        // 深链/新开标签：这一条就是根，关播放页只能改写地址，不能 back
        st.root = 1;
      }
      history.replaceState(st, '', h);
    }
    lastPageKey = key;
    return;
  }
  if (location.hash === h) {
    // 地址已经是目标值：最多补一下 pk（早期条目没有），绝不 push
    if (!(history.state && history.state.pk === key)) {
      history.replaceState(stOf(key, h, true), '', h);
    }
    lastPageKey = key;
    return;
  }
  // push 的判据是「页面」变了（模式 / 账号 / 搜索词 / 视频），不是「地址栏变了」：
  // 作者页签、搜索页签这种同页内的变化一律 replace，翻页/排序/筛选压根不写 hash。
  // 拿当前条目自带的 pk 比，而不是内存里的 lastPageKey：后者一旦和浏览器真实条目
  // 对不上，就会凭空多推一条一模一样的地址（后退一次没反应）。
  const cur = entryPk();
  const push = nav === 'push' ||
    (nav !== 'replace' && cur != null && key !== cur);
  if (push) history.pushState(stOf(key, h), '', h);
  else history.replaceState(stOf(key, h, true), '', h);
  lastPageKey = key;
}

/* 地址栏 → 「页面」标识：决定这次变化该进历史还是就地替换。
   故意**不含**搜索词和视频 id —— 同一次搜索里改词、播放页里滑到下一个视频，
   都还是「同一个页面」，就地替换地址栏就行，不然历史会被撑成几十条。 */
function pageKeyOf(h) {
  const r = readHash(h);
  if (!r) return '';
  if (r.mode === 'v') return 'play';
  if (r.mode === 'author') return 'author:' + (r.author || '');
  if (r.mode === 'search') return 'search';
  return r.mode;
}

function readHash(hash) {
  const h = (hash != null ? hash : location.hash).replace(/^#\/?/, '');
  if (!h) return null;
  const [path, qs] = h.split('?');
  const seg = path.split('/').filter(Boolean).map((x) => decodeURIComponent(x));
  const p = new URLSearchParams(qs || '');
  const m = seg[0] || '';
  if (m === 'author' && seg.length > 1) {
    const t = p.get('tab') || '';
    return { mode: 'author', author: seg.slice(1).join('/'), tab: ['dy', 'img'].includes(t) ? t : 'local',
             // ?same=1：油猴在抖音线上主页点「找同源作者」跳过来，落地就自动开面板。
             // 一次性意图 —— landing 的 syncHash 会把地址栏 replace 成干净地址，不留历史。
             same: p.get('same') === '1' };
  }
  if (m === 'v' && seg[1]) return { mode: 'v', id: seg[1] };
  if (m === 'search') return { mode: 'search', q: p.get('q') || '', tab: p.get('tab') || 'all',
                               img: p.get('img') || '',
                               // &m=sem 才走语义搜画面；不带就是原来的关键词搜索
                               m: p.get('m') === 'sem' ? 'sem' : 'kw' };
  if (m === 'me') return { mode: 'me', tab: seg[1] || 'liked' };
  if (['rec', 'new', 'fav', 'history', 'authors', 'liked', 'cfg', 'watch', 'wall'].includes(m)) return { mode: m };
  return null;
}

/* ───────────── 识别画面：以图搜库的结果 ─────────────
   点播放页那颗「识别画面」＝ 截当前这一帧 → 后端 /api/frame/search（转 Drecall
   CLIP 以图搜）→ 命中路径映射回库里作品 → 落到「搜索结果」页。
   结果按 token 存在内存 + sessionStorage：地址栏只带 token（#/search?img=xxx），
   刷新、后退都还能把这一页原样铺回来；过期了就让用户重新点一次。 */
const IMGQ = new Map();
const IMGQ_STORE = 'dylib.imgq.v1';
const IMGQ_KEEP = 5;
try {
  (JSON.parse(sessionStorage.getItem(IMGQ_STORE) || '[]') || []).forEach((x) => {
    if (x && x.k) IMGQ.set(x.k, x);
  });
} catch (e) { /* 存坏了就当没有 */ }
function imgqSave() {
  try {
    const arr = [...IMGQ.entries()].slice(-IMGQ_KEEP).map(([k, v]) => Object.assign({ k }, v));
    sessionStorage.setItem(IMGQ_STORE, JSON.stringify(arr));
  } catch (e) { /* 配额满了就只留内存里的，不影响本页 */ }
}

/* 结果按 token 回服务端取一次（油猴脚本在 douyin.com 上搜完跳过来的那条路）。
   服务端只留最近 20 次 / 6 小时，取不到就当过期处理。 */
async function fetchFrameResult(token) {
  try {
    const r = await api('/api/frame/res?token=' + encodeURIComponent(token));
    if (!r || !r.ok || !Array.isArray(r.items) || !r.items.length) return null;
    return {
      qimg: r.qimg || '', n: r.n, unmatched: r.unmatched || 0,
      ms: r.ms || 0, engine: r.engine_ms || 0, items: r.items, idx: r.idx || null,
      q: r.q || '', counts: r.counts || null, sem_error: r.sem_error || '',
      // 油猴在 douyin.com 上搜的会带 ?from=dyu；直接复制 token 地址打开的没有，
      // 别把人家的本地搜索也标成「来自抖音页面」
      src: '抖音页面', remote: /[?&]from=dyu\b/.test(location.search),
      // 两段式：这次结果里可能少了刚归档的（那边搜的时候还没进索引）。
      // stok 就是服务端 token，第二枪带着它回来、由后端取回查询图。
      stok: r.token || token, vid: r.vid || '',
      need_refresh: !!r.need_refresh, added: r.added || 0,
    };
  } catch (e) {
    return null;
  }
}

/* 截当前这一帧（视频 → canvas；图文 → 当前那张图 / 视频段）。
   返回 dataURL；拿不到（画面没解码 / 跨域污染）返回 '' —— 此时把 vid + 秒数
   交给后端，让它自己从磁盘抽帧兜底。 */
function snapFrame() {
  const shot = (src, w, h) => {
    if (!w || !h) return '';
    const s = Math.min(1, 1280 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.88);
  };
  try {
    if (imgTL && !el.pImg.hidden) {
      const box = el.pImgTrack.querySelector('.p-img-item[data-k="' + imgTL.i + '"]');
      const m = box && (box.querySelector('img:not(.p-img-under)') || box.querySelector('video'));
      if (m) {
        const out = m.tagName === 'VIDEO'
          ? shot(m, m.videoWidth, m.videoHeight)
          : shot(m, m.naturalWidth, m.naturalHeight);
        if (out) return out;
      }
    }
    const v = el.video;
    if (v && !v.hidden && v.videoWidth) return shot(v, v.videoWidth, v.videoHeight);
  } catch (e) { /* SecurityError：画面来自跨域图床，交给后端 */ }
  return '';
}

/* 搜索结果：视频 + 作者一次拿回来，切页签不再请求。
   两条找法分开走（见 S.searchMode）：
     · 关键词 → /api/search      SQL 比标题 / 作者 / 抖音号里的字，几十毫秒
     · 语义   → /api/sem/search  Drecall CLIP 把话编码成向量比画面，1~4 秒、有长尾
   语义这条只命中作品，作者按命中的作品归堆（和图搜同一套 imgAuthors）。 */
async function loadSearch() {
  const seq = ++S.listSeq;              // 与 loadList 共用序号：搜索/切页互相作废
  const sem = S.searchMode === 'sem';
  let d = null;
  try {
    // 语义那条带 idx=0：只拿现有索引搜，不先建索引（建索引 1~2s + 建完首次搜索
    // 那 3s 编码器初始化，绝大多数时候纯属白等）。要不要补第二枪看 need_refresh。
    d = sem
      ? await api('/api/sem/search?q=' + encodeURIComponent(S.q) + '&idx=0')
      : await api('/api/search?q=' + encodeURIComponent(S.q));
    if (seq !== S.listSeq) return;      // 输入框连续改词：只认最后一次
    if (sem && d && d.ok === false) throw new Error(d.error || '语义搜索失败');
    S.listErr = '';
    if (sem) {
      const items = (d && d.items) || [];
      // total = 候选池全集（同一个词翻页用切片）；旧响应/mock 没给 total 就按本页条数
      const total = Math.max(items.length, Number(d && d.total) || 0);
      const au = imgAuthors(items);
      S.search = { videos: items, authors: au,
                   counts: { videos: total, authors: au.length },
                   sem: Object.assign({}, d || {}, {
                     total, next: (d && d.next != null) ? d.next : items.length,
                     has_more: !!(d && d.has_more) }) };
    } else {
      S.search = d;
    }
  } catch (e) {
    if (seq !== S.listSeq) return;
    console.error(e);
    S.listErr = (e && e.message) || '搜索失败';
    S.search = sem
      ? { videos: [], authors: [], counts: { videos: 0, authors: 0 },
          sem: { ok: false, error: S.listErr } }
      : { videos: [], authors: [], counts: { videos: 0, authors: 0 } };
  }
  S.list = S.search.videos || [];
  S.total = (S.search.counts && S.search.counts.videos) || 0;
  // 语义那条的第二枪：后端说「索引落后」（有新归档还没进向量库）才发。
  // 不在这里直接发 —— 交给 renderGrid 末尾踢，那时第一屏才画完：
  // 补完要就地插卡片，DOM 不存在就没法插，而且人得先看见结果。
  S.semJob = (sem && d && d.need_refresh && !S.listErr)
    ? { seq, q: S.q } : null;
}

/* 语义搜索的第二枪：第一屏已经画出来了，再让后端补一次索引重搜（idx=1）。
   用户 2026-12-10 的思路 —— 先直接搜（快）→ 先给第一轮结论 → 在这基础上建索引重搜
   → 有新的就动态插进列表。绝大多数时候结果一模一样，那就一声不响。
   真多了几条：只把新卡片插到它该在的位置，已有卡片一个节点都不重建
   （不闪白、不重放 img、滚动位置不跳）。 */
let semSeq = 0;
function semAlive(job, my) {
  return my === semSeq && job.seq === S.listSeq && S.mode === 'search'
    && S.searchMode === 'sem' && !!S.search.sem && (S.q || '') === job.q;
}
function semFail() {
  S.search.sem = Object.assign({}, S.search.sem,
    { refreshing: false, idx2: { ms: 0, idx_ms: 0, added: 0, fail: 1 } });
  renderSearchHead(null);
}
async function semRefresh(job) {
  const my = ++semSeq;
  // 已经「加载更多」翻了 k 页的话，这一枪要按已加载条数整段重取（不能只拿第一页，
  // 否则补完索引会把翻出来的页冲掉）；limit 最多 300（Drecall top_k 上限）。
  const hadN = (S.list || []).length || 0;      // 记的是「发枪那一刻」的列表长度
  const loaded = Math.min(300, Math.max(60, hadN));
  S.search.sem = Object.assign({}, S.search.sem, { refreshing: true });
  renderSearchHead(null);
  let d = null;
  try {
    d = await api('/api/sem/search?q=' + encodeURIComponent(job.q)
      + '&idx=1&offset=0&limit=' + loaded);
  } catch (e) {
    console.warn('补索引重搜失败（第一轮结果照常用）', e);
    if (semAlive(job, my)) semFail();
    return;
  }
  // 回来时人可能已经换词 / 切页签 / 切回关键词了 —— 这一枪作废，
  // 绝不能把旧的这批结果贴到新列表上（那是「列表和标题对不上」的老坑）
  if (!semAlive(job, my)) return;
  if ((S.list || []).length !== hadN) {
    // 这一枪飞在路上时用户又点了「加载更多」：别用旧长度的结果把新翻的页冲掉
    S.search.sem = Object.assign({}, S.search.sem, { refreshing: false });
    renderSearchHead(null);
    return;
  }
  if (!d || d.ok === false) { semFail(); return; }

  const items = (d && d.items) || [];
  const prev = S.search.sem || {};
  const before = (S.list || []).map((x) => String(x.id));
  const after = items.map((x) => String(x.id));
  const bSet = new Set(before), aSet = new Set(after);
  const keptOld = before.filter((id) => aSet.has(id));
  const keptNew = after.filter((id) => bSet.has(id));
  const added = after.filter((id) => !bSet.has(id));
  // 补索引只是「往候选里加东西」，老作品之间已经算出来的相似度不会变 → 相对顺序照旧。
  // 真变了（同分换序那种极小概率）就整屏重画，别硬插出一个错的顺序。
  const sameOrder = keptOld.length === keptNew.length
    && keptOld.every((v, i) => v === keptNew[i]);
  const au = imgAuthors(items);
  const total = Math.max(items.length, Number(d.total) || (d.counts && d.counts.videos) || 0);
  const oldTotal = Number(prev.total) || before.length;
  const grew = Math.max(0, total - oldTotal);
  const top = el.viewGrid ? el.viewGrid.scrollTop : 0;
  S.search = Object.assign({}, S.search, {
    videos: items, authors: au,
    counts: { videos: total, authors: au.length },
    sem: Object.assign({}, prev, {
      ms: prev.ms, idx: prev.idx,     // 用户等的还是第一轮那条时间，别被后台这一枪改大
      total, next: (d.next != null ? d.next : items.length),
      has_more: (d.has_more != null ? !!d.has_more : total > items.length),
      refreshing: false,
      idx2: { ms: d.ms || 0, idx_ms: (d.idx && d.idx.ms) || 0,
              added: added.length, grew, reorder: sameOrder ? 0 : 1 },
    }),
  });
  S.list = items;
  S.total = total;
  renderSearchHead(null);
  renderSearchAuthors();
  if (sameOrder && items.length && (S.searchTab || 'all') !== 'author') {
    patchGridInPlace(items);
    el.gridEmpty.hidden = true;
    el.more.hidden = !(S.list.length < S.total);
    savePageState();
    syncJump();
  } else {
    renderGrid();
    if (el.viewGrid) el.viewGrid.scrollTop = top;
    markSemNew(added);
  }
}

/* 语义搜画面翻页（「加载更多」/ 滚到底）：
   后端同一个词只打一次 Drecall，候选池按相似度排好放在内存里，翻页只是切片（~30ms 起）。
   补索引那一枪（semRefresh）结果回来时若列表已经翻长了会主动退让，不冲掉已加载的页。 */
let semMoreBusy = false;
async function loadSemMore() {
  if (semMoreBusy || S.mode !== 'search' || S.searchMode !== 'sem') return;
  const sem = S.search && S.search.sem;
  if (!sem || sem.ok === false) return;
  if (S.list.length >= S.total) return;
  const q = S.q;
  const off = Number(sem.next != null ? sem.next : S.list.length) || 0;
  semMoreBusy = true;
  el.btnMore.textContent = '加载中…';
  let d = null;
  try {
    d = await api('/api/sem/search?q=' + encodeURIComponent(q)
      + '&offset=' + off + '&limit=60&idx=0');
  } catch (e) { d = null; }
  semMoreBusy = false;
  el.btnMore.textContent = '加载更多';
  // 换词 / 切页 / 切回关键词 → 这批不要了
  if (S.mode !== 'search' || S.searchMode !== 'sem' || S.q !== q) return;
  if (!d || d.ok === false) {
    toast((d && d.error) || '加载更多失败，稍后再试');
    return;
  }
  const have = new Set(S.list.map((x) => String(x.id)));
  const add = (d.items || []).filter((x) => !have.has(String(x.id)));
  S.list = S.list.concat(add);
  const au = imgAuthors(S.list);
  const total = Math.max(Number(d.total) || 0, S.list.length);
  S.total = total;
  S.search = Object.assign({}, S.search, {
    videos: S.list, authors: au,
    counts: { videos: total, authors: au.length },
    sem: Object.assign({}, sem, {
      total, next: (d.next != null ? d.next : off + (d.items || []).length),
      has_more: !!d.has_more,
      unmatched: d.unmatched != null ? d.unmatched : sem.unmatched,
    }),
  });
  renderGrid();
}

/* 「识别画面」的第二枪：第一屏已经画出来，再让后端补一次索引重跑以图搜（idx=1）。
   和语义那条同一套（见 semRefresh）—— 区别只是查询是张图：凭第一轮的服务端 token
   回去，后端按 token 取回那张图，前端不用把整帧再传一遍（油猴跳过来的本地页面
   手里也只有 token，根本没有图）。结果没变就一声不响，多了几条就地插卡片。 */
let imgSeq = 0;
function imgAlive(job, my) {
  return my === imgSeq && S.mode === 'search' && (S.imgKey || '') === job.key
    && !!(S.search && S.search.img);
}
function imgFail(q) {
  q.refreshing = false;
  q.idx2 = { ms: 0, idx_ms: 0, added: 0, fail: 1 };
  if (S.mode === 'search' && S.search && S.search.img) renderSearchHead(S.search.img);
}
async function imgRefresh(job) {
  const my = ++imgSeq;
  const cur = IMGQ.get(job.key);
  if (!cur || !cur.stok) return;
  cur.refreshing = true;
  renderSearchHead(cur);
  let d = null;
  try {
    d = await post('/api/frame/search',
      { tok: cur.stok, q: cur.q || '', vid: cur.vid || '', idx: 1 });
  } catch (e) {
    console.warn('识别画面补索引重搜失败（第一轮结果照常用）', e);
    if (imgAlive(job, my)) imgFail(cur);
    return;
  }
  // 回来时人可能已经换了别的图 / 退回列表了 —— 这一枪作废，别贴到新列表上
  if (!imgAlive(job, my)) return;
  if (!d || !d.ok || !Array.isArray(d.items)) { imgFail(cur); return; }

  const items = d.items;
  const before = (S.list || []).map((x) => String(x.id));
  const after = items.map((x) => String(x.id));
  const bSet = new Set(before), aSet = new Set(after);
  const keptOld = before.filter((id) => aSet.has(id));
  const keptNew = after.filter((id) => bSet.has(id));
  const added = after.filter((id) => !bSet.has(id));
  // 补索引只是往候选里加东西，老作品之间的相似度不会变 → 相对顺序应当照旧。
  // 真变了（同分换序）就整屏重画，别硬插出一个错的顺序。
  const sameOrder = keptOld.length === keptNew.length
    && keptOld.every((v, i) => v === keptNew[i]);
  const au = imgAuthors(items);
  const top = el.viewGrid ? el.viewGrid.scrollTop : 0;
  // 第一轮那份结果就地升级：刷新 / 后退回来看到的也是补过索引的这一批，
  // 不会又退回少几张的旧数据
  Object.assign(cur, {
    items, n: items.length, counts: d.counts || cur.counts,
    unmatched: d.unmatched || 0, added: d.added || 0,
    need_refresh: false, refreshing: false,
    idx2: { ms: d.ms || 0, idx_ms: (d.idx && d.idx.ms) || 0,
            added: added.length, reorder: sameOrder ? 0 : 1 },
  });
  imgqSave();
  S.search = Object.assign({}, S.search, {
    videos: items, authors: au,
    counts: { videos: items.length, authors: au.length }, img: cur,
  });
  S.list = items;
  S.total = items.length;
  renderSearchHead(cur);
  renderSearchAuthors();
  if (sameOrder && items.length && (S.searchTab || 'all') !== 'author') {
    patchGridInPlace(items);
    el.gridEmpty.hidden = true;
    el.more.hidden = true;
    savePageState();
    syncJump();
  } else {
    renderGrid();
    if (el.viewGrid) el.viewGrid.scrollTop = top;
    markSemNew(added);
  }
}

/* 就地插卡片：老节点原地不动，只把缺的按新顺序插进去、把没有的删掉。
   返回插入了几张。语义搜索和图搜的第二枪共用（两段式：第一枪结果先出来，
   补完索引重搜后只往列表里插差的，绝不整屏重建）。 */
function patchGridInPlace(items) {
  const box = el.grid;
  const have = new Map();
  $$('.card[data-id]', box).forEach((n) => have.set(String(n.dataset.id), n));
  const want = new Set(items.map((x) => String(x.id)));
  have.forEach((n, id) => { if (!want.has(id)) n.remove(); });
  let n = 0, prev = null;
  items.forEach((x) => {
    const id = String(x.id);
    const node = have.get(id);
    if (node) { prev = node; return; }
    const tpl = document.createElement('template');
    tpl.innerHTML = cardHTML(x).trim();
    const card = tpl.content.firstElementChild;
    if (!card) return;
    card.classList.add('sem-new');          // 闪一下，让人知道这条是刚补进来的
    if (prev) prev.after(card); else box.prepend(card);
    have.set(id, card);
    prev = card;
    n += 1;
  });
  return n;
}

/* 整屏重画那条路（顺序变了 / 在作者页签）也要把新补的标出来 */
function markSemNew(ids) {
  (ids || []).forEach((id) => {
    const n = el.grid.querySelector('.card[data-id="' + String(id) + '"]');
    if (n) n.classList.add('sem-new');
  });
}

/* ───────────── 网格 ───────────── */
const relDate = (ts) => {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const diff = (Date.now() - d.getTime()) / 86400000;
  if (diff < 1) return '今天';
  if (diff < 2) return '昨天';
  if (diff < 7) return Math.floor(diff) + '天前';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
};

/* 封面左下角两个标记：♥ 喜欢（红=本地已赞，后面的数字是下载时的抖音赞数）+ ★ 收藏。
   两者独立、图标不同 —— 以前一颗心同时挂在收藏按钮上，看着像「收藏被显示成了点赞」。 */
function cardMarksHTML(it) {
  const n = it._ext ? 0 : Math.round(Number(it.ndigg) || 0);
  return `<div class="cmarks">
      <button class="like ${it.liked ? 'on' : ''}" data-liked="${it.id}"
        title="本地喜欢（只记本机${n ? '；数字是下载那一刻的抖音点赞数，不会联网刷新' : ''}）">
        <svg class="i"><use href="#i-heart"/></svg>${n ? fmtNum(n) : ''}</button>
      <button class="fav ${it.fav ? 'on' : ''}" data-fav="${it.id}" title="本地收藏">
        <svg class="i"><use href="#i-star"/></svg></button>
    </div>`;
}

function cardHTML(it) {
  const pct = it.dur ? Math.min(100, ((it.pos || 0) / it.dur) * 100) : 0;
  const done = it.dur && it.pos >= it.dur - 2;
  const dur = it.dur ? clock(it.dur) : '';
  const watched = it.watched_at && !done ? '看到 ' + clock(it.pos) : '';
  const corner = S.mode === 'history'
    ? `<button class="corner on" data-del="${it.id}" title="从历史移除">
         <svg class="i"><use href="#i-close"/></svg></button>` : '';
  // 自定义排序时右上角的「置顶 / 置尾」：一次一条，不用为了挪到最前手动滚几十屏。
  // 平时这两个按钮也在 DOM 里（display:none），靠 #grid.pin-on 一键显示/隐藏。
  const pinBtns = `<div class="pin">
      <button type="button" data-pin="top" title="置顶：挪到这一屏最前">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
             stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16"/><path d="M12 20V8"/><path d="M6 13l6-6 6 6"/></svg>
      </button>
      <button type="button" data-pin="bottom" title="置尾：挪到这一屏最后">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
             stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16"/><path d="M12 4v12"/><path d="M6 11l6 6 6-6"/></svg>
      </button></div>`;
  // 图文作品角标（左上角）：原图 + 视频段 + 背景音乐都在这一个作品里，
  // 点开是同一个播放页里轮播还原，跟普通视频区分开。
  const nArt = (it.album && (it.album.files || []).length) || 0;
  const abadge = nArt
    ? `<span class="calbum" title="图文作品：${nArt} 个素材（点开在播放页里轮播还原）">
         <svg class="i" viewBox="0 0 24 24"><rect x="3.2" y="4.6" width="12.4" height="14.8" rx="2"/><path d="M18.4 7.2l2.4-1.1v11.8l-2.4-1.1z"/></svg>图文</span>`
    : '';
  // 「识别画面 / 图 + 文」的结果卡：右上角说清楚它凭什么进来的
  //   both / img → 画面相似度（both 再挂个「文」）；kw → 关键词命中；text → CLIP 语义命中
  const via = it.via || '';
  let sim = '';
  if (via === 'kw') {
    sim = `<span class="csim kw" title="标题 / 作者 / 抖音号命中了关键词，画面不一定像">关键词</span>`;
  } else if (via === 'text') {
    sim = `<span class="csim sem" title="CLIP 文本语义相似：画面的描述对上了，标题里不一定有这个字"
      >${it.sim ? `语义 ${Math.round(it.sim * 100)}%` : '语义'}</span>`;
  } else if (it.sim) {
    const tip = it.self ? '这就是你刚才正在看的作品'
      : (via === 'both' ? '画面像，文字也命中' : '与这一帧的相似度（CLIP 余弦）');
    sim = `<span class="csim${it.self ? ' self' : ''}" title="${tip}"
      >${it.self ? '本条 ' : ''}${Math.round(it.sim * 100)}%${via === 'both' ? ' · 文' : ''}</span>`;
  }
  // 「批量移档」多选中：卡片左上角给勾选圈，选中态整卡描边（只作者页本地作品会开）
  const picking = !!S.pick && S.mode === 'author' && (S.authorTab || 'local') === 'local';
  const picked = picking && S.pick.has(String(it.id));
  return `<div class="card${picking ? ' picking' : ''}${picked ? ' picked' : ''}" data-id="${it.id}">
    <div class="cover">
      <img loading="lazy" src="/thumb/${it.id}" alt="" />
      ${picking ? '<span class="pickck"></span>' : ''}
      ${abadge}
      ${sim}
      ${cardMarksHTML(it)}
      ${dur ? `<span class="badge">${watched || dur}</span>` : ''}
      ${pct > 2 && !done ? `<div class="progress"><i style="width:${pct}%"></i></div>` : ''}
      ${corner}
      ${pinBtns}
    </div>
    <div class="t" title="${esc(titleOf(it))}">${esc(titleOf(it))}</div>
    <div class="b">
      <span class="at-author"${it.author ? ` data-author="${esc(it.author)}" title="进入作者主页"` : ''}>@${esc(showName(it))}</span><span class="dot-s">·</span><span${cardTimeTip(it) ? ` title="${esc(cardTimeTip(it))}"` : ''}>${relDate(cardTime(it))}</span>
    </div>
  </div>`;
}

/* 点赞/收藏里的抖音线上作品（dy_<id>）：文案/作者/点赞数来自标记快照，点开站内播放 */
function dyMarkCardHTML(x) {
  const who = x.nickname || x.author || '抖音';
  const at = x.author_ok && x.author
    ? `data-author="${esc(x.author)}" title="进入作者主页"`
    : (x.sec_uid ? `data-dy-user="${esc('https://www.douyin.com/user/' + x.sec_uid)}" title="去抖音主页"`
                 : `data-dy-user="${esc(x.url || '')}" title="去抖音作品页"`);
  const nImg = (x.imgs || []).length;
  // 线上这条的「标记那一刻」（_q_dy_marks 给的 _ts）；没有就退回快照里的发布时间
  const mt = Number(x._ts) || 0;
  const mtTip = mt ? (markModeOf() === 'fav' ? '收藏时间 ' : '点赞时间 ') + dayOf(mt) : '';
  return `<div class="card dy" data-id="${esc(x.id)}">
    <div class="cover">${x.cover
      ? `<img src="${esc(x.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : '<span class="dyw-noimg">无封面（快照里没有图）</span>'}
      <div class="card-badges"><span class="dy-tag">抖音</span></div>
      ${nImg
        ? `<span class="dyw-nimg"><svg class="i" viewBox="0 0 24 24"><rect x="3.2" y="4.6" width="12.4" height="14.8" rx="2"/><path d="M18.4 7.2l2.4-1.1v11.8l-2.4-1.1z"/></svg>${nImg} 图</span>`
        : ''}
      ${x.digg ? `<span class="digg">♥ ${fmtNum(x.digg)}</span>` : ''}
    </div>
    <div class="t" title="${esc(x.title || '')}">${esc(x.title || '')}</div>
    <div class="b">
      <span class="at-author" ${at}>@${esc(who)}</span><span class="dot-s">·</span><span${mtTip ? ` title="${esc(mtTip)}"` : ''}>${relDate(mt || itime(x))}</span>
    </div>
  </div>`;
}

/* ───────────── 作者页背景图 ───────────── */
/* 抖音作者的背景图顶边是**一直铺到屏幕最上面**的（压在搜索框那一行后面），底边停在
   「作品 / 抖音作品」标签栏上方。以前它挂在 .ah-head 里面，而 .ah-head 在滚动容器里，
   超出容器顶的部分直接被裁掉 —— 所以起点永远和搜索框差一截。
   现在换成 body 下的独立一层（fixed），按 hero 的实际 rect 摆位，滚动时同步跟。 */
let ahBgRaf = 0;
/* 原版这块背景图的高度是**固定的**：拖窗口改宽度，头像/昵称会重排，但图的高度不变。
   以前直接拿「标签栏上沿 - 屏幕顶」当高度，窗口一窄内容换行、图就跟着长高缩短，
   所以看起来忽大忽小。现在封顶成一个常量，只有窄到标签栏压上来、或者往下滚动时
   才会被夹小（那种时候必须让，否则会盖住标签）。 */
const AH_BG_H = 228;

function syncAhBg() {
  const bgEl = el.ahBg;
  if (!bgEl) return;
  const off = () => {
    bgEl.hidden = true;
    document.body.classList.remove('ahbg-on');
  };
  if (S.mode !== 'author' || (el.viewGrid && el.viewGrid.hidden)) return off();
  // 钉住头部时头部是吸顶的不透明块，固定的背景图层会和头部对不上/从缝里透出来 → 收起，
  // 取消钉住再恢复（背景图只有平时（随页面滚动缩小消失）才成立）
  if (S.authorPin) return off();
  const it = heroBase();
  const name = (it.bg || '').trim();
  const hero = document.querySelector('.ah-head');
  if (!name || !hero) return off();

  const r = hero.getBoundingClientRect();
  const tabs = hero.querySelector('.ah-tabs');
  // 底边：标签栏上沿（不是 hero 的底，hero 含标签栏那一行）
  const bottom = tabs ? tabs.getBoundingClientRect().top : r.bottom;
  // 顶边：**屏幕最上面**（0），不是内容区上沿（56px）。抖音的背景图是压在
  // 顶栏/搜索框那一行后面的，起点必须到屏幕顶，否则永远差一条 topbar 的高度。
  const top = 0;
  // 高度封顶 AH_BG_H：正常宽度下恒定（拖动改宽度不会变高变矮），
  // 只有标签栏被挤上来或者往下滚的时候才跟着缩，保证永远压不到标签那一行。
  const h = Math.min(AH_BG_H, Math.round(bottom - top));
  if (h < 40 || bottom <= 0) return off();

  const url = `/bg/${encodeURIComponent(name)}`;
  if (bgEl.dataset.bg !== url) {
    bgEl.dataset.bg = url;
    bgEl.style.backgroundImage = `url("${url}")`;
  }
  // 往下滚时底边跟着内容缩，顶边一直是屏幕顶 —— 看起来就是图被内容推上去
  bgEl.style.top = top + 'px';
  bgEl.style.height = Math.round(h) + 'px';
  bgEl.hidden = false;
  document.body.classList.add('ahbg-on');
}

let ahBgTimer = 0;

function queueAhBg() {
  if (ahBgRaf) return;
  ahBgRaf = requestAnimationFrame(() => { ahBgRaf = 0; syncAhBg(); });
  // headless / 后台标签页里 rAF 可能迟迟不触发（页面没在产帧），补一个宏任务兜底；
  // 真浏览器里它只是提前 30ms 多量一次，开销可忽略。
  clearTimeout(ahBgTimer);
  ahBgTimer = setTimeout(() => {
    ahBgTimer = 0;
    if (ahBgRaf) { cancelAnimationFrame(ahBgRaf); ahBgRaf = 0; }
    syncAhBg();
  }, 30);
}

/* ── 作者主页「钉住头部」──
   S.authorPin 开着时给 #viewGrid 加 .pin-head：CSS 把 #gridHead 变 sticky 吸顶、头部换成
   不透明底，滚动时只有下面的作品列表在滚（滚动容器仍是 #viewGrid，scrollTop/滚动监听全不动）。
   滚动超过 4px 再加 .pin-stuck 出分隔阴影。偏好存 localStorage，全局开关。 */
function syncAuthorPin() {
  const vg = el.viewGrid;
  if (!vg) return;
  const on = S.mode === 'author' && !!S.authorPin;
  vg.classList.toggle('pin-head', on);
  vg.classList.toggle('pin-stuck', on && vg.scrollTop > 4);
  queueAhBg();          // 钉住 → 收起固定背景图层；取消 → 按当前位置恢复
}
function syncPinStuck() {
  const vg = el.viewGrid;
  if (!vg || !vg.classList.contains('pin-head')) return;
  vg.classList.toggle('pin-stuck', vg.scrollTop > 4);
}
function authorPinBtnState() {
  const b = document.getElementById('ahPin');
  if (!b) return;
  const on = !!S.authorPin;
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', on ? '1' : '0');
  b.title = on
    ? '已钉住：滚动时只滚视频列表，上面的作者资料/标签栏/筛选不跟着滚走（点一下取消）'
    : '钉住头部：滚动时只滚视频列表，上面的作者资料/标签栏/筛选不跟着滚走';
  const s = b.querySelector('span');
  if (s) s.textContent = on ? '已钉住' : '钉住';
}
function toggleAuthorPin() {
  S.authorPin = !S.authorPin;
  try { localStorage.setItem('dylib_author_pin', S.authorPin ? '1' : '0'); } catch (e) {}
  syncAuthorPin();
  authorPinBtnState();
  syncJump();           // 列表可视高度变了（多了吸顶头部）→ 右下角跳转显隐/可用状态重算
  toast(S.authorPin ? '已钉住头部：滚动只滚视频列表' : '已取消钉住', 1800);
}
function authorPinHTML() {
  const on = !!S.authorPin;
  return `<button class="af-btn ah-pin-btn${on ? ' on' : ''}" id="ahPin" aria-pressed="${on ? '1' : '0'}"
    title="${on
      ? '已钉住：滚动时只滚视频列表，上面的作者资料/标签栏/筛选不跟着滚走（点一下取消）'
      : '钉住头部：滚动时只滚视频列表，上面的作者资料/标签栏/筛选不跟着滚走'}">
    <svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
      <path d="M8 3h8l-1.2 6.2L18 12.5V14H6v-1.5l3.2-3.3L8 3z"/><path d="M12 14v7"/></svg>
    <span>${on ? '已钉住' : '钉住'}</span>
  </button>`;
}

/* 搜索结果页的页签（综合 / 视频 / 作者；画面识别只有后两个）。
   单纯同页内切状态：地址栏跟上（刷新、后退还能回到这一栏），但不进历史。 */
function bindSearchTabs() {
  $$('[data-stab]', el.gridHead).forEach((b) => {
    b.onclick = () => {
      S.searchTab = b.dataset.stab;
      renderGrid();
      syncHash('replace');
    };
  });
  // 找法切换（关键词 / 语义画面）。两条路的结果是两份完全不同的列表，
  // 所以点一下是「换一种找法重搜」，不是在同一批结果里再筛。
  $$('[data-smode]', el.gridHead).forEach((b) => {
    b.onclick = () => setSearchMode(b.dataset.smode);
  });
}

/* 切找法：关键词 ↔ 语义画面。
   语义那条要走 Drecall 编码 + 建索引，通常 1~4 秒，所以要给明确反馈
   （先铺一句「正在按画面找」再发请求），没写词就不空跑一次。 */
async function setSearchMode(m) {
  m = m === 'sem' ? 'sem' : 'kw';
  if (S.searchMode === m) return;
  S.searchMode = m;
  if (!(S.q || '').trim()) {
    renderGrid();
    syncHash('replace');
    toast(m === 'sem' ? '在上面的搜索框里写一句画面描述，回车就开始找' : '在上面的搜索框里输入要搜的字', 3200);
    return;
  }
  const seq = ++S.listSeq;             // 作废还在半路的那次（刚敲完词就切的情况）
  S.search = { videos: [], authors: [], counts: { videos: 0, authors: 0 },
               sem: { loading: true } };
  S.list = [];
  S.total = 0;
  S.listErr = '';
  renderGrid();
  syncHash('replace');
  if (m === 'sem') toast('按画面内容理解这句话，正在找…', 20000);
  await loadSearch();
  // 不能用进来时那个 seq 判：loadSearch 内部又领了一个号，这里只看「期间有没有又切过」
  if (S.searchMode !== m) return;
  S.idx = 0;
  if (el.viewGrid) el.viewGrid.scrollTop = 0;
  if (!S.listErr) hideToast();
  renderGrid();
}

/* 画面识别的命中作品 → 相似作者。同一个号命中多条只留一行，
   带「命中几条 / 最高相似度」，用来判断这个号里到底堆了多少同一段画面。 */
function imgAuthors(items) {
  const map = new Map();
  (items || []).forEach((it) => {
    const k = it.author;
    if (!k) return;
    let a = map.get(k);
    if (!a) {
      a = {
        author: k,
        nickname: it.nickname || '',
        dy_id: it.dy_id || '',
        follower: it.follower || 0,
        ip_loc: it.ip_loc || '',
        at: it.profile_at || 0,
        n: it.author_count || 0,      // 这个号在库里总共多少作品（不是命中数）
        hits: 0,
        sim: 0,
      };
      map.set(k, a);
    }
    a.hits += 1;
    if ((it.sim || 0) > a.sim) a.sim = it.sim;
  });
  // 排序跟视频页签一个口径：先比最高相似度（按 1% 归档，别让小数的零点几主导顺序），
  // 同一档里再比命中条数 —— 不然图文里那张 100% 的原图作者会被 "2 条 84%" 挤到后面去。
  return [...map.values()].sort((x, y) =>
    (Math.round(y.sim * 100) - Math.round(x.sim * 100)) || (y.hits - x.hits));
}

/* 画面识别结果页的作者卡：抖音号必须是主角（用户的原话就是「查相似作者抖音号」），
   右边挂命中数 + 最高相似度。昵称/头像没补全的号照样能点进去看作品。 */
function imgAuthorCardHTML(a) {
  const pct = Math.round((a.sim || 0) * 100);
  // 只靠关键词进来的号没有画面相似度，别显示「0%」——那是「文字命中」，不是「一点都不像」
  const simTxt = pct ? `${pct}%` : '文字命中';
  const num = a.dy_id || a.author;
  const meta = [
    a.n ? '库里 ' + a.n + ' 个作品' : '',
    a.follower ? fans(a.follower) + ' 粉丝' : '',
    a.ip_loc ? 'IP属地 ' + a.ip_loc : '',
  ].filter(Boolean).join(' · ');
  return `<div class="author-card imga" data-author="${esc(a.author)}" title="归档目录：${esc(a.author)}">
    <img class="ava" src="/avatar/${encodeURIComponent(a.author)}.svg?v=${a.at || 0}" alt="" />
    <div class="info">
      <div class="n">${esc(a.nickname || a.author)}</div>
      <div class="dy">抖音号 <b>${esc(num)}</b>${a.dy_id ? '' : '<i>未补全</i>'}</div>
      <div class="m">${esc(meta)}</div>
    </div>
    <span class="imga-sim" title="这个号命中 ${a.hits} 条，最高相似度 ${pct || '—'}">
      <b>${a.hits}</b> 条 · ${simTxt}</span>
  </div>`;
}

/* 搜索框原本的占位字（index.html 里那句）：切到语义找法时临时换成提示，切回就还原 */
let Q_PH = '';

/* 搜索页顶部的「命中作者」一栏（综合 / 作者两个页签下都有）。
   抽出来是因为语义搜索补完索引后要单独刷新它（命中条数 / 最高相似度会变）。返回是否显示。 */
function renderSearchAuthors() {
  const sAuthors = (S.search && S.search.authors) || [];
  // 语义搜画面命中的也是作品 → 归堆成号，作者卡和图搜一样要显示「命中几条 · 最高相似度」
  const imgMode = !!(S.search && (S.search.img || S.search.sem));
  const auCard = imgMode ? imgAuthorCardHTML : searchAuthorCardHTML;   // 图搜/语义的作者卡要显示抖音号
  const showAuthors = S.searchTab !== 'video' && sAuthors.length > 0;
  el.sAuthors.hidden = !showAuthors;
  el.sAuthors.classList.toggle('is-img', imgMode);
  if (!showAuthors) return false;
  if (S.searchTab === 'all') {
    const top = sAuthors.slice(0, 6);
    el.sAuthors.innerHTML = top.map(auCard).join('') +
      (sAuthors.length > 6 ? `<button class="s-more" data-stab="author">查看全部 ${S.search.counts.authors} 位作者 ›</button>` : '');
    const moreBtn = $('.s-more', el.sAuthors);
    if (moreBtn) moreBtn.onclick = () => { S.searchTab = 'author'; renderGrid(); };
  } else {
    el.sAuthors.innerHTML = sAuthors.map(auCard).join('');
  }
  return true;
}

/* 搜索页头部（画面识别 / 关键词 / 语义画面）。抽成独立函数是因为语义搜索是「两段式」：
   第一轮结果先画出来，后台补完索引重搜之后只需要重画这一块＋就地插卡片
   （见 semRefresh），不能整屏重画 —— 整屏重画会把所有 <img> 重建、滚动位置也跟着跳。 */
function renderSearchHead(im) {
  if (im) {
    // 画面识别 / 图+文：顶部把「查的是哪一帧」摆出来，比一行标题有用得多
    const n = (im.items || []).length;
    const na = (S.search.authors || []).length;
    const c = im.counts || {};
    const bits = [im.q ? `${n} 个结果` : `${n} 个相似作品`];
    if (im.remote) bits.unshift('来自抖音页面');   // 油猴那边搜的：说明没「本条」很正常
    if (im.ms) bits.push((im.ms / 1000).toFixed(1) + ' 秒'
      // 这一格只算第一轮（用户真正等的时间）；补索引那一枪的耗时挂在 idx2 上
      + (im.idx && im.idx.ms >= 200 ? `（含建索引 ${(im.idx.ms / 1000).toFixed(1)}s）` : ''));
    // 两段式：先给结果、后台补索引重搜，状态就在这行小字里。
    // 这一段用红色（.idxb）：旁边全是灰字，「后台正在动 / 结果被改过」得一眼看见。
    if (im.refreshing) bits.push('<span class="idxb">补索引重搜中…</span>');
    else if (im.idx2 && im.idx2.fail) bits.push('<span class="idxb">索引没补上（结果可能少了新归档的）</span>');
    else if (im.idx2 && im.idx2.added) bits.push(`<span class="idxb">补进 ${im.idx2.added} 条</span>`);
    else if (im.idx2 && im.idx2.idx_ms >= 200) bits.push('<span class="idxb">索引已补 · 结果没变</span>');
    if (im.q && c.kw) {
      bits.push(`关键词命中 ${c.kw}${c.both ? `（两边都对上 ${c.both}）` : ''}`);
    }
    if (im.unmatched) bits.push(`另有 ${im.unmatched} 个相似文件不在本地库`);
    const tab = (k, label, num) => `<button class="s-tab ${S.searchTab === k ? 'on' : ''}" data-stab="${k}">${label}${num ? `<b>${num}</b>` : ''}</button>`;
    el.gridHead.innerHTML = `<b>${im.q ? '图 + 文' : '画面识别'}</b>
        <span class="dim">${bits.join(' · ')}</span>
        <div class="s-tabs">${tab('all', '综合', 0)}${tab('video', '视频', n)}${tab('author', '作者', na)}</div>
        <div class="imgq">
          ${im.qimg ? `<span class="imgq-thumb">
            <img class="imgq-pic" src="${esc(im.qimg)}" alt="查询画面">
            <span class="imgq-tools">
              <button type="button" data-iq="crop" title="只框出想找的那一部分，再搜一次">重新裁剪</button>
              <button type="button" data-iq="search" title="用这张图原样再搜一次（刚归档的也能搜到）">重新搜索</button>
            </span>
          </span>` : ''}
          <div class="imgq-tip">
            <b>${im.q ? `画面像「这一帧」，文字像「${esc(im.q)}」` : '按这一帧在全库找相似'}</b>
            <em>${im.q
              ? '两边都对上的排最前，然后是关键词命中的作品，再往下是画面相似的。想只按画面排，把搜索框清空再搜一次。'
              : '相似度从高到低，点开就是播放页；「作者」页签把命中的作品按人归堆，直接看是哪些号。'}<br>
            先用现有索引把结果给出来，后台再补一次索引重搜（有刚归档的才需要），补进来的会闪一下。<br>
            ${im.qimg ? '框选得不对可以重来：鼠标移到左边的缩略图上，点「重新裁剪」只搜一块，或点「重新搜索」用整张图再搜一次。<br>' : ''}
            想回到关键词搜索，直接在顶部搜索框输入。</em>
          </div>
        </div>`;
    bindSearchTabs();
    bindImgqTools(im);
    return;
  }
  const c = (S.search && S.search.counts) || { videos: 0, authors: 0 };
  const sem = S.search && S.search.sem;
  const sm = sem || {};
  const tab = (k, label, n) => `<button class="s-tab ${S.searchTab === k ? 'on' : ''}" data-stab="${k}">${label}${n ? `<b>${n}</b>` : ''}</button>`;
  // 找法切换：两条路的结果完全不同（关键词=标题/作者里的字；语义=画面内容），
  // 所以做成显式选择，不做「两个都跑」——语义那条每次要 1~4 秒，不能陪着每次打字跑。
  const modes = `<div class="s-modes">
      <button class="sm-b ${sem ? '' : 'on'}" data-smode="kw"
        title="在标题 / 作者 / 抖音号 / 备注里找这几个字，快且准">关键词</button>
      <button class="sm-b ${sem ? 'on' : ''}" data-smode="sem"
        title="按画面内容理解这句话（CLIP），标题里没写的描述也找得到">语义画面</button>
    </div>`;
  const bits = [];
  if (sem) {
    if (sm.ms) {
      // 只报「第一轮」的耗时：那是用户真正等的时间。后台补索引那一枪的耗时挂在
      // idx2 上，别把它加进这一格，不然看着像是搜了 6 秒。
      bits.push((sm.ms / 1000).toFixed(1) + ' 秒'
        + (sm.idx && sm.idx.ms >= 200 ? `（含建索引 ${(sm.idx.ms / 1000).toFixed(1)}s）` : ''));
    }
    // 和「识别画面」同一套：补索引这段用红色 .idxb，不走旁边的灰字
    if (sm.refreshing) bits.push('<span class="idxb">补索引重搜中…</span>');
    else if (sm.idx2 && sm.idx2.fail) bits.push('<span class="idxb">索引没补上（结果可能少了新归档的）</span>');
    else if (sm.idx2 && sm.idx2.added) bits.push(`<span class="idxb">补进 ${sm.idx2.added} 条</span>`);
    else if (sm.idx2 && sm.idx2.grew) bits.push(`<span class="idxb">索引已补 · 新进 ${sm.idx2.grew} 条（往下翻可见）</span>`);
    else if (sm.idx2 && sm.idx2.idx_ms >= 200) bits.push('<span class="idxb">索引已补 · 结果没变</span>');
    if (sm.unmatched) bits.push(`另有 ${sm.unmatched} 个相似文件不在本地库`);
  }
  el.gridHead.innerHTML = `<b>${sem ? '语义搜画面' : MODE_TITLE.search}</b>
        <span class="dim">“${esc(S.q)}”${sem
          ? ` · 共 ${c.videos} 个相似作品${S.list.length < c.videos ? `（已显示 ${S.list.length}）` : ''}${bits.length ? ' · ' + bits.join(' · ') : ''}` : ''}</span>
        ${modes}
        <div class="s-tabs">${tab('all', '综合', 0)}${tab('video', '视频', c.videos)}${tab('author', '作者', c.authors)}</div>
        ${sem ? `<div class="sm-note">
          <b>按画面找</b><em>这句话被当成<b>画面描述</b>，跟每一帧的向量比相似度 —— 和「关键词」不是一回事：
          关键词只比标题 / 作者里的字，写了的才找得到；这里比的是画面内容，「一个人在雨里跑步」这种描述也能找。
          相似度 40% 上下就算像，越往下越勉强。改词后按回车重新找。<br>
          先用现有索引把结果给出来，后台再补一次索引重搜（有刚归档的才需要），补进来的会闪一下。<br>
          往下滚到底（或点「加载更多」）继续翻后面的相似作品。</em>
        </div>` : ''}`;
  bindSearchTabs();
}

function renderGrid() {
  hvHide();                 // 整屏重画会把正在悬浮预览的那张卡换掉，先收播放器
  // 搜索框的占位字跟着找法走：语义那条要「回车」是硬要求（打字不自动跑），
  // 不写清楚人会一直等。离开语义态就还原成 index.html 里那句。
  if (!Q_PH) Q_PH = el.q.getAttribute('placeholder') || '';
  const ph = (S.mode === 'search' && S.searchMode === 'sem')
    ? '描述画面来找（如“一个人在雨里跑”），写完按回车'
    : Q_PH;
  if (el.q.placeholder !== ph) el.q.placeholder = ph;
  // 多选只在「作者主页 → 作品 / 纯图」这一屏有意义：切到别的页面/页签自动退出，
  // 否则其它页的卡片也会被画成勾选态（S.pick 还留着）；作品 ↔ 纯图 也互不作数
  // （作品页签存的是 id，纯图页签存的是文件绝对路径）。
  const atab0 = S.authorTab || 'local';
  if (S.pick && (!(S.mode === 'author' && (atab0 === 'local' || atab0 === 'img'))
      || S.pickAuthor !== (S.author || '') || (S.pickTab || 'local') !== atab0)) {
    S.pick = null;              // 换了作者也要清：不然 A 的勾选会带到 B 页去
    S.pickAuthor = '';
    S.pickTab = '';
  }
  // 首页/最新用横版大卡（跟「精选」一致），作者/搜索/收藏/历史/我用竖版小卡
  const small = ['fav', 'history', 'search', 'author', 'me'].includes(S.mode);
  const dyTab = S.mode === 'author' && S.authorTab === 'dy';
  const imgTab = S.mode === 'author' && S.authorTab === 'img';
  el.grid.classList.toggle('small', small);
  el.grid.classList.toggle('dyw', dyTab);
  // 纯图墙铺满整行：不加这个类，#grid 还是 380px 大卡布局，图墙只能挤在一列里
  el.grid.classList.toggle('pure', imgTab);
  // 「待更新」：里面铺的是作者卡，不是作品卡（列宽/行高都跟着换）
  el.grid.classList.toggle('watch', S.mode === 'watch');
  el.gridHead.classList.toggle('is-author', S.mode === 'author');
  el.gridHead.classList.toggle('is-me', S.mode === 'me');
  syncAuthorPin();     // 作者主页钉住头部：只在 author 页给 #viewGrid 挂 .pin-head

  if (S.mode === 'author') {
    el.gridHead.innerHTML = authorHeroHTML();
    bindHero();
    loadLinks();
  } else if (S.mode === 'me') {    el.gridHead.innerHTML = meHeroHTML();
    bindMe();
  } else if (S.mode === 'search') {
    renderSearchHead(S.search && S.search.img);
  } else if (S.mode === 'watch') {
    // 待更新：头部只说明「点一项会同时开两边、然后自己划掉」
    el.gridHead.innerHTML = `<b>待更新</b>
      <span class="dim">${(S.watch || []).length
        ? `${(S.watch || []).length} 个号 · 点一项 = 开本地主页 + 抖音主页，然后从队列里划掉`
        : '队列是空的'}</span>`;
  } else {
    if (S.mode === 'fav' || S.mode === 'liked') {
      // 本地作品 / 抖音作品 两本账分开列，各自计数
      const sc = S.markScope[S.mode] || 'local';
      const t = S.markTotals[S.mode] || { local: 0, dy: 0 };
      el.gridHead.innerHTML = `<b>${MODE_TITLE[S.mode] || ''}</b>
        <div class="s-tabs">
          <button class="s-tab ${sc === 'local' ? 'on' : ''}" data-mscope="local">本地作品<b>${t.local}</b></button>
          <button class="s-tab ${sc === 'dy' ? 'on' : ''}" data-mscope="dy">抖音作品<b>${t.dy}</b></button>
        </div>
        ${sortSelHTML(S.mode)}
        ${S.mode === 'fav' ? collChipsHTML(sc) : ''}`;
    } else {
      // 观看历史右上角给一颗「清空历史」：只清播放记录（history 表），视频文件一个不碰
      const clr = S.mode === 'history'
        ? `<button class="gh-btn" id="histClear" title="清空观看历史（只删播放记录，视频文件不动）">
             <svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
               <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>清空历史</button>`
        : '';
      // 推荐 / 最新 也带条件筛选（日期区间、关键字、点赞、图文…，条件跟作者页同一套）。
      // 推荐默认是「随机打散」，加了筛选之后多半想看固定顺序，所以顺手给个排序下拉。
      const listMode = (S.mode === 'rec' || S.mode === 'new');
      const fctl = listMode
        ? listSortHTML(S.mode) + afButtonHTML(AF_REC) + afPanelHTML(AF_REC)
        : '';
      el.gridHead.innerHTML = `<b>${MODE_TITLE[S.mode] || ''}</b>
        <span class="dim">${S.total ? S.total + ' 个视频'
          : (listMode && afCountIn(afBag(AF_REC)) ? '没有符合条件的作品' : '')}</span>${listMode ? watchBtnHTML() : ''}${fctl}${clr}`;
      if (listMode) bindAfPanel(AF_REC);
      const wb = document.getElementById('watchBtn');
      if (wb) wb.onclick = () => goMode('watch');
    }
  }
  queueAhBg();     // 头部换了，背景图那一层跟着重新量一次

  const followMode = S.mode === 'me' && S.meTab === 'follow';
  const isSearch = S.mode === 'search';
  // 语义搜索补完索引之后只重画这一块＋就地插卡片，所以要能单独调
  // （renderGrid 走同一份代码，非搜索页照旧把这一栏收起来）
  let showAuthors = false;
  if (isSearch) showAuthors = renderSearchAuthors();
  else el.sAuthors.hidden = true;
  const hideGrid = followMode || (isSearch && S.searchTab === 'author');
  el.grid.hidden = hideGrid;
  el.followGrid.hidden = !followMode;
  if (followMode) {
    el.followGrid.innerHTML = S.follow.map(followCardHTML).join('');
  } else if (!hideGrid) {
    // 点赞/收藏列表里混着抖音线上作品标记（dy_<id>，点开跳抖音原链）
    if (S.mode === 'watch') {
      el.grid.innerHTML = (S.watch || []).map(watchCardHTML).join('');
    } else if (imgTab) {
      el.grid.innerHTML = pureGridHTML();
    } else {
      el.grid.innerHTML = dyTab ? dyWorksHTML()
        : S.list.map((x) => (x._dy ? dyMarkCardHTML(x) : cardHTML(x))).join('');
    }
    if (dyTab) {
      const b = document.getElementById('dywMore');
      if (b) {
        b.onclick = () => loadDyWorks(false);
        if (dywMoreIO) dywMoreIO.disconnect();
        dywMoreIO = new IntersectionObserver((es) => {
          for (const e of es) {
            if (e.isIntersecting && b.dataset.busy !== '1') b.onclick();
          }
        }, { rootMargin: '500px' });
        dywMoreIO.observe(b);
      }
      $$('.dyw-card', el.grid).forEach((c) => {
        c.onclick = () => openDyPlay(Number(c.dataset.di) || 0);
      });
    }
  }
  const n = isSearch && S.searchTab === 'author' ? ((S.search && S.search.authors) || []).length
    : (S.mode === 'watch' ? (S.watch || []).length
      : (followMode ? S.follow.length : (dyTab ? ((S.dyw && S.dyw.items.length) || 0) : S.list.length)));
  // 空列表的文案：加载失败 / 被筛选条件筛空 / 真没内容，三种要分清
  const bad = !!S.listErr;
  const emptyTxt = el.gridEmpty.querySelector('span');
  if (emptyTxt) {
    const filtered = (S.mode === 'rec' || S.mode === 'new') ? afCountIn(afBag(AF_REC))
      : (S.mode === 'author'
        ? afCountIn(afBag(AF_AUTHOR)) + ((S.authorFname || '').trim() ? 1 : 0) + (S.authorRoot ? 1 : 0)
        : 0);
    // 搜索页在「语义画面」这条路上：空着的两种含义要说清（正在找 / 真没像的），
    // 否则会跟关键词搜不到时的「这里还没有内容」混成一句
    const semQ = S.mode === 'search' && (S.search && S.search.sem);
    emptyTxt.textContent = bad
      ? '加载失败：' + S.listErr + '（点下面「重试」）'
      : filtered
        ? '没有符合筛选条件的作品，点「筛选」里的「重置」试试'
        : semQ
          ? (semQ.loading
            ? '正在按画面内容找…（通常 1 秒内，刚归档的稍后会自动补进来）'
            : '没有画面能跟这句话对得上的作品。换个说法再试（描述画面而不是评价，比如「一个人在雨里跑」），或者切回「关键词」按字面找')
          : '这里还没有内容';
  }
  if (el.gridRetry) {
    el.gridRetry.hidden = !bad;
    el.gridRetry.onclick = async () => {
      if (S.mode === 'search' && !S.imgKey) await loadSearch();
      else await loadList(true);
      renderGrid();
    };
  }
  el.gridEmpty.hidden = !bad && (dyTab || imgTab || n > 0 || showAuthors);
  el.grid.hidden = hideGrid || bad;
  // 语义搜的作者页签也能「加载更多」：作者按已加载的作品归堆，翻页才看得到后面的作者
  const semAuMore = S.mode === 'search' && S.searchMode === 'sem' && S.searchTab === 'author';
  el.more.hidden = bad || dyTab || imgTab || followMode || (hideGrid && !semAuMore) ||
    !(S.mode !== 'history' && S.list.length < S.total);
  bindDragSort();
  bindSortSel();
  bindMarkTabs();
  bindCollChips();
  const hc = document.getElementById('histClear');
  if (hc) hc.onclick = clearHistory;
  // 每次重画都把「当前列表 + 滚动位置」存一份，回退时才能原样还原
  savePageState();
  // 卡片右上角的置顶/置尾只在「自定义排序」时挂出来（按时间/点赞时没有顺序可调，
  // 摆着两颗按钮只会让人以为能改）
  // 多选时也收起来：那会儿点卡片是勾选，角标浮在上面容易误触（批量走浮条的置顶/置尾）
  el.grid.classList.toggle('pin-on', !hideGrid && !S.pick && !!sortableCfg());
  syncPickBar();          // 多选退出 / 进入都靠它同步底部操作条
  syncJump();             // 列表长短变了，右下角首尾跳转跟着显/隐
  // 语义搜索的第二枪：第一屏画完、卡片都在 DOM 里了，才去补索引重搜（要就地插卡片）。
  // 已经离开搜索页就别发了（那批结果没人看，白白占着 Drecall 建索引）。
  if (S.semJob) {
    const j = S.semJob;
    S.semJob = null;
    if (S.mode === 'search') semRefresh(j);
  }
  // 「识别画面」的第二枪同一条纪律，只是换成补索引后重跑一次以图搜
  if (S.imgJob) {
    const j = S.imgJob;
    S.imgJob = null;
    if (S.mode === 'search' && S.imgKey) imgRefresh(j);
  }
}

/* 清空观看历史：按钮在「观看历史」右上角。只删 history 表的播放记录
   （「看到哪」的进度也一起没了），视频文件、索引、点赞收藏全不受影响。 */
async function clearHistory() {
  const n = S.total || S.list.length || 0;
  if (!n) return toast('历史本来就是空的');
  if (!confirm(`清空全部 ${n} 条观看历史？\n只删播放记录和「看到哪」的进度，视频文件一个都不动。`)) return;
  const btn = document.getElementById('histClear');
  if (btn) { btn.disabled = true; btn.textContent = '清空中…'; }
  try {
    const d = await post('/api/history/clear', {});
    if (!d.ok) throw new Error(d.error || '清空失败');
    toast(d.n ? `已清空 ${d.n} 条观看历史` : '历史本来就是空的');
    await loadList(true);
    renderGrid();
    loadStats();
  } catch (e) {
    toast(String(e.message || e));
    const b = document.getElementById('histClear');
    if (b) { b.disabled = false; b.textContent = '清空历史'; }
  }
}

/* 点赞/收藏页（含「我的」里的点赞/收藏）的「本地作品 / 抖音作品」子页签 */
function bindMarkTabs() {
  $$('[data-mscope]', el.gridHead).forEach((b) => {
    b.onclick = async () => {
      const sc = b.dataset.mscope;
      const kind = sortKindOf();          // me 模式下是 liked/fav，不是 'me'
      if ((S.markScope[kind] || 'local') === sc) return;
      S.markScope[kind] = sc;
      await loadList(true);
      renderGrid();
      setNav(S.mode);
    };
  });
}

/* ── 拖拽排序：点赞 / 收藏 / 关注 / 作者页本地作品（拖完即存，刷新后保持） ──
   只有排在下拉框选「自定义排序」时才可拖；按时间/默认看列表没有排序的意义 */
function sortKindOf() {
  if (S.mode === 'fav' || S.mode === 'liked') return S.mode;
  if (S.mode === 'author') return 'videos';
  if (S.mode === 'me') return S.meTab === 'follow' ? 'follow' : S.meTab;
  return '';
}

function sortableCfg() {
  const kind = sortKindOf();
  if (kind && sortOf(kind) !== 'custom') return null;
  if (S.mode === 'fav' || S.mode === 'liked')
    return { root: el.grid, sel: '.card', kind: S.mode, key: 'id' };
  if (S.mode === 'author' && S.authorTab === 'local')
    return { root: el.grid, sel: '.card', kind: 'videos', key: 'id' };
  if (S.mode === 'me' && (S.meTab === 'liked' || S.meTab === 'fav'))
    return { root: el.grid, sel: '.card', kind: S.meTab, key: 'id' };
  if (S.mode === 'me' && S.meTab === 'follow')
    return { root: el.followGrid, sel: '.author-card', kind: 'follow', key: 'author' };
  return null;    // 其它列表不排序（推荐/最新/历史/搜索/抖音线上作品）
}

/* 收藏列表：卡片任何时候都能拖 —— 自定义排序时拖动是排序，拖到收藏夹 chip 上是归档 */
function isFavList() {
  const tab = S.mode === 'me' ? S.meTab : S.mode;
  return tab === 'fav';
}

function bindDragSort() {
  const cfg = sortableCfg();
  const favDrag = isFavList();
  for (const root of [el.grid, el.followGrid]) {
    const sel = (cfg && cfg.root === root) ? cfg.sel : null;
    // 平时拖卡片 = 排序 / 拖进收藏夹；多选移档期间拖卡片 = **移到别的标签页**
    // （没勾选时也能拖：拖哪条就移哪条，不用先勾；2026-12-04 用户要求）
    const canDrag = S.pick ? (root === el.grid)
                           : (!!sel || (favDrag && root === el.grid));
    $$('.card,.author-card,.dyw-card', root).forEach((x) => { x.draggable = canDrag; });
  }
}

/* 页内拖拽（排序 / 拖进收藏夹）正在进行：别把它当成「从别的标签页拖来」——
   上一次取消掉的多选拖拽会在共享存储里留个 2 分钟有效的 token，排序时会被误认。 */
let mvLocalDrag = false;
/* 排序拖拽进行中：这期间禁掉「加载更多」那条路（loadList + renderGrid）——
   renderGrid 是整屏 innerHTML，会把正在拖的那张卡换成新节点，原生拖拽当场断掉。
   下导航条要拉后面的页时，走的是只追加新卡片的 appendCardsInPlace()。 */
let pinDragOn = false;
/* 松手落在上/下导航条上：只算用它滚过屏，位置一点不动（dragend 里据此还原并提示） */
let pinDropCancel = false;

(function initDnd() {
  const grab = (e) => (e.target.closest ? e.target.closest('.card,.author-card,.dyw-card') : null);
  const chipAt = (e) => {
    const c = e.target.closest ? e.target.closest('.coll-chip[data-coll]') : null;
    return c && c.dataset.coll !== '' ? c : null;   // 「全部」是筛选，不当放置目标
  };
  const clearHover = () => $$('.coll-chip.drop-on').forEach((c) => c.classList.remove('drop-on'));
  let dragEl = null, dragRoot = null, origOrder = null, origSet = null, dropColl;

  /* 拖到视口上/下边缘时自动滚：离边越近越快（最高 45px/帧）。
     只解决「手要一直按着不放」；想一步到最前/最后，拖到上/下导航条上去（不搬这张卡的位置）。 */
  let autoV = 0, autoRAF = 0;
  function scrollTick() {
    const n = el.viewGrid;
    if (!autoV || !dragEl || !n) { autoV = 0; autoRAF = 0; return; }
    const before = n.scrollTop;
    n.scrollTop = before + autoV;
    if (n.scrollTop === before) { autoV = 0; autoRAF = 0; return; }   // 到顶/到底就别空转
    autoRAF = requestAnimationFrame(scrollTick);
  }
  function autoScrollAt(y) {
    const n = el.viewGrid;
    if (!dragEl || !n || n.offsetParent === null) return;
    const r = n.getBoundingClientRect();
    const m = 110;
    let v = 0;
    if (y < r.top + m) v = -Math.ceil((r.top + m - y) / 5);
    else if (y > r.bottom - m) v = Math.ceil((y - (r.bottom - m)) / 5);
    autoV = Math.max(-45, Math.min(45, v));
    if (autoV && !autoRAF) autoRAF = requestAnimationFrame(scrollTick);
  }
  function stopScroll() {
    autoV = 0;
    if (autoRAF) { cancelAnimationFrame(autoRAF); autoRAF = 0; }
  }

  /* ── 上/下导航条：拖到条上就把列表滚到最前 / 最后，松手不改顺序 ──────────────
     以前这里做的是「落上去 = 置顶/置尾」，但 .pindrop 的 pointer-events 被写成了
     none，条子收不到任何拖拽事件 —— 那两颗条从来没生效过（2026-12-07 用户报「没有用」）。
     现在换成导航件：
       · 上条 → scrollTop = 0，一步到最前；
       · 下条 → 滚到最后；列表没加载完就边滚边把后面的页拉下来，但**只往 grid 里追加
         新卡片、绝不调 renderGrid()** —— 整屏 innerHTML 会把正在拖的那张卡换成新节点，
         原生拖拽当场断掉，dragend 可能不再冒到 root 上，dragEl 就永远清不掉。
     指针一离开条子就停（边缘自动滚那套还在），松手落在条子上 = 放弃这次移动。 */
  let pinJumpDir = '', pinJumpSeq = 0;
  function appendCardsInPlace(from) {
    const mk = (x) => (x && x._dy ? dyMarkCardHTML(x) : cardHTML(x));
    const add = (S.list || []).slice(from).map(mk).join('');
    if (add) el.grid.insertAdjacentHTML('beforeend', add);
  }
  async function pinJumpBottom() {
    const n = el.viewGrid;
    if (!n) return;
    const seq = ++pinJumpSeq;
    const bar = el.pinDropBot;
    // 图墙 / 抖音作品那两版卡片不是 cardHTML 出来的，增量追加会画错，它们就只滚已加载的底
    const plain = dragRoot === el.grid
      && !(S.mode === 'author' && (S.authorTab || 'local') !== 'local');
    n.scrollTop = n.scrollHeight;                 // 先把已加载的底顶出来
    let guard = 0;
    while (plain && dragEl && seq === pinJumpSeq && !S.listErr
           && S.list.length < S.total && guard++ < 40) {
      const before = S.list.length;
      if (bar) bar.classList.add('busy');
      await loadList(false);
      if (seq !== pinJumpSeq || !dragEl) return;
      if (S.list.length === before) break;
      appendCardsInPlace(before);
      n.scrollTop = n.scrollHeight;               // 内容长高了，再贴一次底
    }
    if (bar) bar.classList.remove('busy');
    if (seq === pinJumpSeq) n.scrollTop = n.scrollHeight;
  }
  function pinJump(dir) {
    if (pinJumpDir === dir) return;               // dragover 每帧都来，一趟只做一次
    pinJumpDir = dir;
    stopScroll();
    const n = el.viewGrid;
    if (!n) return;
    if (dir === 'top') {
      pinJumpSeq++;                               // 上条：把还在跑的「拉到底」停掉
      n.scrollTop = 0;
    } else {
      pinJumpBottom();
    }
  }

  // 条子自己就是拖拽目标（pointer-events:auto）。松手落在条子上不做事，只算「导航过」。
  for (const pair of [[el.pinDropTop, 'top'], [el.pinDropBot, 'bottom']]) {
    const d = pair[0], dir = pair[1];
    if (!d) continue;
    d.addEventListener('dragover', (e) => {
      if (!dragEl) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
      d.classList.add('on');
      pinJump(dir);
    });
    d.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && d.contains(e.relatedTarget)) return;   // 刚挪到条子内部元素上，不算离开
      d.classList.remove('on');
      if (pinJumpDir === dir) { pinJumpDir = ''; pinJumpSeq++; }
    });
    d.addEventListener('drop', (e) => {
      if (!dragEl) return;
      e.preventDefault();
      e.stopPropagation();
      d.classList.remove('on');
      pinDropCancel = true;           // 只当导航用过：位置一点不动
    });
  }

  for (const root of [el.grid, el.followGrid]) {
    root.addEventListener('dragstart', (e) => {
      const it = grab(e);
      if (!it || !it.draggable) return;
      if (S.pick) return;            // 多选移档期间：这个手势属于「拖到别的标签页」那条逻辑
      dragEl = it; dragRoot = root; dropColl = undefined;
      mvLocalDrag = true;
      pinDragOn = true;              // 这期间禁止「加载更多」整屏重画（见 pinDragOn 注释）
      pinDropCancel = false;
      origOrder = [...it.parentNode.children];
      origSet = new Set(origOrder);   // 拖到「滚到最后」时后面会插进一批新卡片，还原/判变化都得排除它们
      it.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', it.dataset.id || it.dataset.author || 'x'); } catch (err) {}
      if (root === el.grid && isFavList()) showDropBar();
      // 自定义排序：屏幕上/下沿浮出「滚到最前 / 最后」的导航条
      const cfg0 = sortableCfg();
      if (cfg0 && cfg0.root === root) showPinDrops(true);
    });
    root.addEventListener('dragover', (e) => {
      if (!dragEl) return;
      autoScrollAt(e.clientY);
      const cfg = sortableCfg();
      if (!cfg || cfg.root !== root) return;    // 非自定义排序：不重排，只等落到收藏夹
      e.preventDefault();
      const t = grab(e);
      if (!t || t === dragEl) return;
      const r = t.getBoundingClientRect();
      // 网格是二维的，看指针落在目标卡片左半还是右半决定插前面/后面
      const before = ((e.clientX - r.left) / Math.max(1, r.width)) < 0.5;
      t.parentNode.insertBefore(dragEl, before ? t : t.nextSibling);
    });
    root.addEventListener('drop', (e) => { if (dragEl) e.preventDefault(); });
    /* 把拖拽期间为了预览挪过的卡片还原成拖之前的顺序。
       🔴 不能简单地逐张 appendChild：拖到「滚到最后」补过页之后，网格尾部多了一批新卡片，
       逐张 append 会把这些原有卡片全甩到新卡片后面（顺序直接乱掉）。
       正确做法是把原有那批按原顺序打包，插到「第一张新卡片」之前。 */
    function restoreOrder() {
      if (!origOrder || !origOrder.length) return;
      const parent = origOrder[0].parentNode;
      if (!parent) return;
      const firstNew = [...parent.children].find((n) => !origSet.has(n)) || null;
      const frag = document.createDocumentFragment();
      origOrder.forEach((n) => frag.appendChild(n));
      parent.insertBefore(frag, firstNew);
    }
    root.addEventListener('dragend', () => {
      if (!dragEl) return;
      mvLocalDrag = false;
      pinDragOn = false;
      pinJumpDir = ''; pinJumpSeq++;      // 停掉还在跑的「拉到底」
      const vid = dragEl.dataset.id || '';
      const to = dropColl;
      const cancelled = pinDropCancel; pinDropCancel = false;
      dragEl.classList.remove('dragging');
      // 拖拽过程中为了预览插进了别的卡中间，落到收藏夹 / 取消时都要还原
      if (to !== undefined || cancelled) restoreOrder();
      // 只在不落夹、且顺序真变了的时候才存排序（避免白写一次 ord）。
      // 🔴 只看原有那批卡片的相对顺序：补页追加的新卡片会让 children 长度变长，
      //    拿整串比长度必然「变了」，Esc 取消 / 落在条子上都会白写一次 432 行的重编号。
      const nowOrder = origOrder
        ? [...dragEl.parentNode.children].filter((n) => origSet.has(n)) : null;
      const changed = !!nowOrder && nowOrder.some((n, i) => n !== origOrder[i]);
      dragEl = null; dragRoot = null; origOrder = null; origSet = null; dropColl = undefined;
      stopScroll();
      showPinDrops(false);
      hideDropBar(); clearHover();
      // 落在条子上只是用它导航：顺序一点不动，提示一句怎么放
      if (cancelled) toast('导航条只负责滚屏，松手不改顺序；把卡片拖回列表放到想放的位置', 3400);
      else if (to === 'new') moveToNewColl(vid);
      else if (to !== undefined) moveToColl(vid, to);
      else if (changed) commitDnd();
    });
  }
  // 收藏夹 chip 作为放置目标：页面顶部那排 chips + 拖拽时浮出的归档条都算
  document.addEventListener('dragover', (e) => {
    if (!dragEl) return;
    const c = chipAt(e);
    if (!c) { clearHover(); return; }
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
    clearHover(); c.classList.add('drop-on');
  });
  document.addEventListener('drop', (e) => {
    if (!dragEl) return;
    const c = chipAt(e);
    if (!c) return;
    e.preventDefault();
    dropColl = c.dataset.coll;
  });
})();

/* 拖拽收藏时浮在顶部的归档条：收藏夹列表长起来以后，顶上那排 chips 可能已经滚出屏幕 */
function showDropBar() {
  let bar = document.getElementById('collDropBar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'collDropBar';
    document.body.appendChild(bar);
  }
  const chips = ['<span class="cdb-tip">拖到这里归档</span>',
    '<button class="coll-chip" data-coll="0">未分类</button>'];
  for (const c of S.collections) chips.push(`<button class="coll-chip" data-coll="${c.id}">${esc(c.name)}</button>`);
  chips.push('<button class="coll-chip cc-new" data-coll="new">＋ 新建</button>');
  bar.innerHTML = chips.join('');
  bar.hidden = false;
}

function hideDropBar() {
  const bar = document.getElementById('collDropBar');
  if (bar) bar.hidden = true;
}

/* 拖到收藏夹 chip 上：归档这条收藏（collId='0' → 未分类） */
async function moveToColl(vid, collId) {
  if (!vid) return;
  const tab = S.mode === 'me' ? S.meTab : S.mode;
  const scope = S.markScope[tab] || 'local';
  const cid = String(collId);
  await post('/api/coll/set', { vid, coll_id: cid === '0' ? 0 : Number(cid) }).catch(() => {});
  const c = S.collections.find((x) => String(x.id) === cid);
  toast(cid === '0' ? '已移到「未分类」' : `已移到「${c ? c.name : '收藏夹'}」`);
  await loadCollections();
  // 正筛着别的夹时，这条要跟着从当前列表消失（重新取一遍，总数才准）
  if (String(S.collSel[scope] ?? '') !== '' && String(S.collSel[scope]) !== cid) await loadList(true);
  renderGrid();
}

async function moveToNewColl(vid) {
  const name = (prompt('新收藏夹名字') || '').trim();
  if (!name) return;
  try {
    const d = await post('/api/collections', { op: 'create', name });
    if (!d.ok) return;
    await loadCollections();
    await moveToColl(vid, String(d.id));
  } catch (e) { toast('建失败：' + e.message); }
}

function commitDnd() {
  const cfg = sortableCfg();
  if (!cfg) return;
  const ids = $$(cfg.sel, cfg.root).map((x) => x.dataset[cfg.key] || '');
  if (!ids.length || ids.some((x) => !x)) return;
  if (cfg.kind === 'follow') {
    const m = new Map(S.follow.map((x) => [x.author, x]));
    S.follow = ids.map((i) => m.get(i)).filter(Boolean);
  } else {
    const m = new Map(S.list.map((x) => [x.id, x]));
    S.list = ids.map((i) => m.get(i)).filter(Boolean);
  }
  post('/api/order', { kind: cfg.kind, ids }).catch(() => {});
}

/* ══════════════════════════════════════════════════════════════════════
   自定义排序：置顶 / 置尾 / 上移一位 / 下移一位 / 移到第 N 位

   为什么单独做一套（而不是只靠拖）：
     作者主页 500 条、一屏只加载 60 条。想把第 400 条拖到最前，得先滚几十屏；
     自动滚只能省「手」，省不了「找落点」。所以给四把钥匙：

       卡片右上角 ⤒ ⤓           一次一条，点完到位（用户提的方案 A）
       拖到屏幕上/下沿的导航条    拖上去就把列表滚到最前/最后，落点自己放（B）
       右键菜单                 上移/下移/移到第 N 位这类微调（C）
       多选浮条「置顶 / 置尾」   一批一起挪（D）

   落库只改行上的 ord（videos / liked / fav / followed），文件和其它字段一个不碰。
   置顶 = MIN(ord)-1、置尾 = MAX(ord)+1 —— 单行 SQL 就够。**不能套 /api/order 那套
   整屏重编号**：它只认「已经加载出来的那一屏」，滚不到的行会被挤到最后。
   ══════════════════════════════════════════════════════════════════════ */

/* 这张卡在当前列表里对应「哪张表 + 哪一行」。
   videos 的 ord 存在视频行上、但只在同一个号内部比较，所以 author 必须一起带上，
   否则拿全库 MIN/MAX 去置顶，会把别的号的作品一起顶下去。 */
function pinCtxOf(node) {
  const cfg = sortableCfg();
  if (!cfg || !node) return null;
  if (cfg.kind === 'follow') {
    const a = node.dataset.author || '';
    return a ? { kind: 'follow', key: a, author: a } : null;
  }
  const id = node.dataset.id || '';
  if (!id) return null;
  const it = (S.list || []).find((x) => String(x.id) === id);
  return { kind: cfg.kind, key: id, author: (it && it.author) || S.author || '' };
}

let pinBusy = false;
async function pinDo(ctx, op, extra) {
  if (pinBusy) return null;                 // 连点就忽略后一次，避免两个请求互相踩
  pinBusy = true;
  try {
    const body = Object.assign({ kind: ctx.kind, op: op }, extra || {});
    if (ctx.kind === 'follow') body.author = ctx.key;
    else body.id = ctx.key;
    if (ctx.kind === 'videos') body.author = ctx.author;
    const d = await post('/api/order/pin', body);
    if (!d || !d.ok) throw new Error((d && d.error) || '接口没返回成功');
    return d;
  } catch (e) {
    toast('排序没改成：' + String((e && e.message) || e));
    return null;
  } finally {
    pinBusy = false;
  }
}

function cardElById(id) {
  return $$('.card', el.grid).find((c) => c.dataset.id === String(id)) || null;
}
function focusCard(id) {
  const c = cardElById(id);
  if (c) c.scrollIntoView({ block: 'center' });
}
function flashCard(id) {
  const c = cardElById(id);
  if (!c) return;
  c.classList.add('pin-flash');
  setTimeout(() => c.classList.remove('pin-flash'), 1100);
}

/* ── 撤销条：改完排序 6 秒内能一键还原 ──
   置顶/置尾只动这一行的 ord（别的行没被碰），所以把原值写回就是精确还原
   ——原本 ord 是 NULL 的也会还原成 NULL（不然会从「按时间兜底」跳到最前）。 */
let undoTimer = 0, undoFn = null;
function hideUndo() {
  clearTimeout(undoTimer);
  undoTimer = 0;
  undoFn = null;
  if (el.undoTip) el.undoTip.hidden = true;
  if (el.undoJump) el.undoJump.hidden = true;
}
function showUndo(text, fn, jumpId) {
  if (!el.undoTip) return;
  el.undoTxt.textContent = text;
  undoFn = fn || null;
  el.undoGo.hidden = !fn;
  // 「置尾」之后这条在最末，得翻到底才看得见 —— 给个一步到位的入口（用户选的 c）
  if (el.undoJump) {
    el.undoJump.hidden = !jumpId;
    el.undoJump.dataset.jumpId = jumpId || '';
  }
  el.undoTip.hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndo, 6000);
}

async function undoPin(ctx, old) {
  if (!old || !Object.keys(old).length) return;
  const body = { kind: ctx.kind, op: 'set', ords: old };
  if (ctx.author) body.author = ctx.author;      // 后端 set 并不需要它，带上更保险
  const d = await post('/api/order/pin', body).catch(() => null);
  if (!d || !d.ok) { toast('没还原成功：' + ((d && d.error) || '接口失败')); return; }
  await loadList(true);
  renderGrid();
  focusCard(ctx.key);
  toast('已还原');
}

/* 一路拉完再跳到底：只在用户明确点「去末尾」时才做，平时不预取 */
async function jumpToEnd() {
  hideUndo();
  let guard = 0;
  while (!S.listErr && S.list.length < S.total && guard++ < 80) {
    const before = S.list.length;
    await loadList(false);
    if (S.list.length === before) break;
  }
  renderGrid();
  if (el.viewGrid) el.viewGrid.scrollTop = el.viewGrid.scrollHeight;
}

/* 真正的执行口：单条的各种 op 都走这里，UI 提示也统一 */
async function pinApply(ctx, op, extra) {
  const d = await pinDo(ctx, op, extra);
  if (!d) return;
  if (d.noop) {
    toast(op === 'up' ? '已经是最前面了' : op === 'down' ? '已经是最后面了' : '位置没变');
    return;
  }
  await loadList(true);
  renderGrid();
  if (op === 'top') {
    if (el.viewGrid) el.viewGrid.scrollTop = 0;
    flashCard(ctx.key);
    showUndo('已置顶', () => undoPin(ctx, d.old));
  } else if (op === 'bottom') {
    showUndo('已置尾', () => undoPin(ctx, d.old), ctx.key);
  } else {
    focusCard(ctx.key);        // 上移/下移/移到第 N 位：把这一条送回视野中间
  }
}

/* 卡片右上角两颗小按钮：捕获阶段先掐掉 mousedown，否则一点就变成拖拽 */
el.grid.addEventListener('mousedown', (e) => {
  if (e.target.closest && e.target.closest('.pin')) {
    e.preventDefault();
    e.stopImmediatePropagation();     // 别让卡片进入拖拽
  }
}, true);
// 🔴 必须 stopImmediatePropagation：卡片「点开播放页」的监听也挂在 el.grid 上，
//    stopPropagation 只挡别的元素、挡不住同一元素上的其它监听器。
el.grid.addEventListener('click', (e) => {
  const b = e.target.closest ? e.target.closest('.pin [data-pin]') : null;
  if (!b) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const card = b.closest('.card');
  const ctx = pinCtxOf(card);
  if (ctx) pinApply(ctx, b.dataset.pin);
});

/* ── 右键菜单（C）：只在能排序的列表里接管，其它地方保留浏览器默认菜单 ── */
const PM_ICON = {
  top: '<path d="M4 4h16"/><path d="M12 20V8"/><path d="M6 13l6-6 6 6"/>',
  bot: '<path d="M4 20h16"/><path d="M12 4v12"/><path d="M6 11l6 6 6-6"/>',
  up: '<path d="M12 19V6"/><path d="M6 12l6-6 6 6"/>',
  down: '<path d="M12 5v13"/><path d="M6 12l6 6 6-6"/>',
  pos: '<path d="M4 7h9"/><path d="M4 12h16"/><path d="M4 17h6"/>',
};
function pmIcon(k) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round">' + (PM_ICON[k] || '') + '</svg>';
}
let pmCtx = null;
function closePinMenu() {
  if (el.pinMenu) el.pinMenu.hidden = true;
  pmCtx = null;
}
function openPinMenu(x, y, card, ctx) {
  if (!el.pinMenu) return;
  // 视觉上的「上移」在倒序（dir=asc）下正好是后端 ord 的 down —— 按屏幕看到的来
  const rev = dirOf(ctx.kind, sortOf(ctx.kind)) === 'asc';
  const idx = (S.list || []).findIndex((v) => String(v.id) === String(ctx.key)
    || String(v.author) === String(ctx.key));
  const n = (S.list || []).length;
  el.pinMenu.innerHTML =
    `<button type="button" data-pm="top">${pmIcon('top')}置顶<i>最前</i></button>`
    + `<button type="button" data-pm="bottom">${pmIcon('bot')}置尾<i>最后</i></button>`
    + '<div class="pm-sp"></div>'
    + `<button type="button" data-pm="${rev ? 'down' : 'up'}"${idx <= 0 ? ' disabled' : ''}>`
    + `${pmIcon('up')}上移一位</button>`
    + `<button type="button" data-pm="${rev ? 'up' : 'down'}">${pmIcon('down')}下移一位</button>`
    + `<button type="button" data-pm="pos">${pmIcon('pos')}移到第 N 位…`
    + `<i>${idx >= 0 ? idx + 1 : '?'}/${n}</i></button>`;
  el.pinMenu.hidden = false;
  el.pinMenu.style.left = '0px';
  el.pinMenu.style.top = '0px';
  const r = el.pinMenu.getBoundingClientRect();
  el.pinMenu.style.left = Math.max(10, Math.min(x, innerWidth - r.width - 10)) + 'px';
  el.pinMenu.style.top = Math.max(10, Math.min(y, innerHeight - r.height - 10)) + 'px';
  pmCtx = ctx;
}
el.grid.addEventListener('contextmenu', (e) => {
  const card = e.target.closest ? e.target.closest('.card') : null;
  if (!card) return;
  const ctx = pinCtxOf(card);
  if (!ctx) return;              // 非自定义排序：不接管，保留浏览器那套
  e.preventDefault();
  openPinMenu(e.clientX, e.clientY, card, ctx);
});
if (el.pinMenu) {
  el.pinMenu.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('[data-pm]') : null;
    if (!b || b.disabled || !pmCtx) return;
    const ctx = pmCtx;
    const op = b.dataset.pm;
    closePinMenu();
    if (op === 'pos') {
      const v = prompt('挪到第几位？（从 1 开始）', '1');
      const n = parseInt(v, 10);
      if (!n || n < 1) return;
      pinApply(ctx, 'pos', { pos: n });
    } else {
      pinApply(ctx, op);
    }
  });
}
document.addEventListener('click', (e) => {
  if (!el.pinMenu || el.pinMenu.hidden) return;
  if (e.target.closest && e.target.closest('#pinMenu')) return;
  closePinMenu();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && el.pinMenu && !el.pinMenu.hidden) closePinMenu();
});
if (el.viewGrid) el.viewGrid.addEventListener('scroll', () => {
  if (el.pinMenu && !el.pinMenu.hidden) closePinMenu();
  syncPinStuck();     // 钉住头部时：滚过 4px 给头部加分隔阴影
}, { passive: true });

/* ── 多选浮条「置顶 / 置尾」（D）：一批按当前显示顺序整体挪到一头 ── */
async function pinBatch(where) {
  if (!S.pick || !S.pick.size) return toast('先勾选要挪的作品', 2500);
  if (!sortableCfg()) return toast('先把排序切到「自定义排序」，置顶/置尾才有意义', 3200);
  const ids = S.list.filter((x) => x && S.pick.has(String(x.id))).map((x) => String(x.id));
  if (!ids.length) return;
  const ctx = { kind: 'videos', key: ids[0], author: S.author || '' };
  const d = await pinDo(ctx, where, { ids: ids, author: ctx.author });
  if (!d) return;
  exitPick();
  await loadList(true);
  renderGrid();
  if (where === 'top') {
    if (el.viewGrid) el.viewGrid.scrollTop = 0;
    flashCard(ids[0]);
  }
  showUndo(`已置${where === 'top' ? '顶' : '尾'} ${ids.length} 条`,
    () => undoPin(ctx, d.old), where === 'bottom' ? ids[0] : '');
}
if (el.pkTop) el.pkTop.onclick = () => pinBatch('top');
if (el.pkBot) el.pkBot.onclick = () => pinBatch('bottom');

/* ── 右下角首尾跳转：上下两段各管一头（单键切换永远得猜方向） ── */
function syncJump() {
  if (!el.jump) return;
  const n = el.viewGrid;
  const show = !!n && n.offsetParent !== null && n.scrollHeight > n.clientHeight + 80;
  el.jump.hidden = !show;
  if (!show) return;
  const bT = el.jump.querySelector('[data-jump="top"]');
  const bB = el.jump.querySelector('[data-jump="bot"]');
  const atTop = n.scrollTop <= 6;
  const atBot = n.scrollTop + n.clientHeight >= n.scrollHeight - 8;
  const more = !S.listErr && S.list.length < S.total;
  if (bT) bT.disabled = atTop;
  // 还没拉完时「到底」永远可点：点了会接着把剩下的页拉完
  if (bB) bB.disabled = atBot && !more;
  // 多选浮条冒出来时让位（它 fixed 在底部居中，窄屏会撞上）
  el.jump.style.bottom = (el.pickBar && !el.pickBar.hidden) ? '96px' : '';
}
if (el.jump) {
  el.jump.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('[data-jump]') : null;
    if (!b || b.disabled) return;
    if (b.dataset.jump === 'top') {
      if (el.viewGrid) el.viewGrid.scrollTop = 0;
    } else {
      if (el.viewGrid) el.viewGrid.scrollTop = el.viewGrid.scrollHeight;
      if (!S.listErr && S.list.length < S.total) jumpToEnd();
    }
  });
}
if (el.undoGo) {
  el.undoGo.onclick = () => {
    const f = undoFn;
    hideUndo();
    if (f) f();
  };
}
if (el.undoJump) {
  el.undoJump.onclick = () => {
    const id = el.undoJump.dataset.jumpId || '';
    jumpToEnd().then(() => { if (id) flashCard(id); });
  };
}

/* ── 拖拽导航条：initDnd 里在 dragstart/dragend 打开、关闭；拖到条上只滚屏不改位置 ── */
function showPinDrops(on) {
  for (const d of [el.pinDropTop, el.pinDropBot]) {
    if (!d) continue;
    d.hidden = !on;
    d.classList.remove('on');
    d.classList.remove('busy');
  }
  if (!on) pinDropCancel = false;
}

/* ───────────── 我的 ───────────── */
function meHeroHTML() {
  const d = S.meData || {};
  const tab = S.meTab === 'follow' ? 'follow' : S.meTab;
  // 「我的」里只算本地那本账；抖音作品的标记去下面的「抖音作品」子页签看
  const tabs = [
    ['liked', '点赞', d.liked || 0, 0],
    ['fav', '收藏', d.fav || 0, 0],
    ['follow', '关注', d.followed || 0, 0],
  ];
  const isMark = tab === 'liked' || tab === 'fav';
  const sc = S.markScope[tab] || 'local';
  const t = S.markTotals[tab] || { local: d[tab] || 0, dy: 0 };
  return `<div class="me-hero">
    <div class="me-ava">
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <path d="M21.6 3.2c.5 3 2.3 5.2 5.4 5.6v3.6c-2 .2-3.9-.4-5.6-1.5v8.6c0 5.1-3.4 8.5-8 8.5-4.3 0-7.6-3.1-7.6-7.2 0-4.2 3.4-7.3 7.9-7.1.4 0 .8 0 1.2.1v3.9c-.4-.1-.8-.2-1.3-.2-2.2 0-3.9 1.4-3.9 3.4 0 2 1.6 3.4 3.7 3.4 2.3 0 3.9-1.6 3.9-4.3V3.2z"/>
      </svg>
    </div>
    <div class="me-main">
      <div class="me-name">${esc(d.name || '我的抖音库')}</div>
      <div class="me-sub">本地 ${fans(d.total || 0)} 个视频 · ${fans(d.authors || 0)} 位作者${
        d.need_fill ? ' · ' + d.need_fill + ' 位待补全' : ''}</div>
    </div>
  </div>
  <div class="me-tabs">
    ${tabs.map(([k, label, num, dy]) =>
      `<button class="me-tab ${S.meTab === k ? 'on' : ''}" data-metab="${k}">${label}<b>${num}</b>${
        dy ? `<i class="dy-n" title="抖音线上作品标记">抖 <b>${dy}</b></i>` : ''}</button>`).join('')}
    <div class="sp"></div>
    ${isMark ? '' : sortSelHTML(tab)}
  </div>
  ${isMark ? `<div class="me-bar">
    <div class="s-tabs">
      <button class="s-tab ${sc === 'local' ? 'on' : ''}" data-mscope="local">本地作品<b>${t.local}</b></button>
      <button class="s-tab ${sc === 'dy' ? 'on' : ''}" data-mscope="dy">抖音作品<b>${t.dy}</b></button>
    </div>
    ${sortSelHTML(tab)}
  </div>` : ''}
  ${tab === 'fav' ? collChipsHTML(sc) : ''}`;
}

function bindMe() {
  $$('[data-metab]').forEach((b) => {
    b.onclick = async () => {
      const k = b.dataset.metab;
      if (S.meTab === k) return;
      S.meTab = k;
      if (k === 'follow') {
        await loadFollow();
        renderGrid();
      } else {
        if (k === 'fav') await loadCollections();
        await loadList(true);
        renderGrid();
      }
      setNav('me');
      syncHash('replace');   // 页签同步进地址栏（/me/liked、/me/fav…），不进历史
    };
  });
  // 扫描 / 清理已搬到侧栏「配置」面板统一管理
}

/* ══════════════ 配置面板：数据源目录 / 扫描 / 清理失效 ══════════════ */
let cfgTimer = null;
let cfgScanning = false;

function cfgRowHTML(r = {}) {
  const fa = r.folder_author || 'auto';
  const bad = r.exists === false;
  const arch = !!r.archive;
  const exc = (r.exclude || []).join('\n');
  const nExc = (r.exclude || []).length;
  return `<div class="cfg-row${arch ? ' arch' : ''}">
    <i class="cfg-dot ${bad ? 'bad' : 'ok'}" title="${bad ? '目录不存在（检查盘符 / 路径）' : '目录正常'}"></i>
    ${arch ? '<span class="cfg-arch" title="归档目录：在上面「归档目录」那一节里改路径">归档</span>' : ''}
    <input class="cfg-path" value="${esc(r.path || '')}" spellcheck="false"${arch ? ' readonly title="归档目录的路径在上面的「归档目录」一节里改"' : ''} placeholder="例如 D:\\video\\抖音仓库" />
    <select class="cfg-fa" title="文件夹名当作者的策略">
      <option value="auto"${fa === 'auto' ? ' selected' : ''}>auto · 同名才用</option>
      <option value="always"${fa === 'always' ? ' selected' : ''}>always · 一直用</option>
      <option value="never"${fa === 'never' ? ' selected' : ''}>never · 不用</option>
    </select>
    <button class="cfg-excl${nExc ? ' on' : ''}" title="扫描时跳过的子目录（不进这些文件夹）">排除${nExc ? `<b>${nExc}</b>` : ''}</button>
    ${arch ? '' : '<button class="cfg-del" title="删除此目录">×</button>'}
    <div class="cfg-excl-box" hidden>
      <div class="cfg-excl-main">
        <textarea class="cfg-excl-txt" spellcheck="false" placeholder="每行一个目录，三种写法都行：&#10;子目录名（任意深度同名目录，如 已删除）&#10;相对路径（如 2024\\旧片）&#10;绝对路径（如 D:\\media\\tmp）">${esc(exc)}</textarea>
        <div class="cfg-excl-foot">
          <button class="cfg-excl-test" title="只遍历目录，看看这几条规则到底命中了哪些文件夹">检查命中</button>
          <span class="cfg-excl-res"></span>
        </div>
      </div>
      <span class="cfg-excl-tip">这几个目录连同子目录都不扫、不入库；已入库的记录会变成「失效」从列表消失（源文件一个不碰，取消排除后重扫会自动回来）。</span>
    </div>
  </div>`;
}

async function renderCfg() {
  let d = { roots: [] };
  try { d = await api('/api/roots'); } catch (e) {}
  const roots = d.roots || [];
  el.cfgTotal.textContent = roots.length ? roots.length + ' 个目录' : '';
  el.cfgList.innerHTML = roots.length
    ? roots.map(cfgRowHTML).join('')
    : '<div class="cfg-empty">还没有数据源目录，点「添加目录」加一个（把装视频的文件夹指进来）</div>';
  // 归档目录 + 挂载设置（同一份 /api/dlcfg，页面上分两节显示）
  try {
    const c = await api('/api/dlcfg');
    el.cfgArchRoot.value = c.root || '';
    el.cfgArchScan.checked = c.scan !== false;
    el.cfgArchState.textContent = c.root
      ? (c.exists ? '目录可用' : '目录还不存在，第一次归档时自动创建') : '';
    el.cfgDlQ.value = c.quality || 'max';
    el.cfgDlMerge.checked = !!c.merge;
    el.cfgDlState.textContent = c.scan === false ? '归档目录没加入数据源：只落盘，不进本地库' : '';
    el.cfgDelNoConfirm.checked = !!c.del_no_confirm;
    DEL_NO_CONFIRM = !!c.del_no_confirm;
    el.cfgDelState.textContent = c.del_no_confirm ? '已开启：播放页删除直接执行' : '关闭：删除前会确认一次';
    // 列表卡片鼠标悬浮即播
    S.hoverPlay = c.hover_play !== false;
    el.cfgHoverPlay.checked = S.hoverPlay;
    // 列表悬浮预览默认出声（默认静音，点预览的播放/喇叭后自动记住）
    S.hoverSound = !!c.hover_sound;
    if (el.cfgHoverSound) el.cfgHoverSound.checked = S.hoverSound;
    el.cfgPlayState.textContent = S.hoverPlay
      ? ('已开启：列表卡片悬浮自动播放' + (S.hoverSound ? '（预览默认出声）' : '（预览默认静音，点播放/喇叭开声）'))
      : '已关闭：悬浮不自动播放';
    // 大屏格子鼠标悬浮自动开声（大屏页单独一个开关）
    S.wallHoverSound = c.wall_hover_sound !== false;
    if (el.wallHoverSound) el.wallHoverSound.checked = S.wallHoverSound;
    // 时间显示开关是纯前端的（localStorage），服务端配置里没有这一项
    el.cfgTimeSrc.checked = (TSRC === 'name');
    el.cfgTimeSrc.onchange = async () => {
      setNameTime(el.cfgTimeSrc.checked);
      toast(el.cfgTimeSrc.checked ? '列表时间改用文件名里的发布时间' : '列表时间改用文件属性时间');
      await loadList(true);
      renderGrid();
    };
  } catch (e) {}
  pollCfgScan(true);
}

function cfgCollect() {
  const roots = [], seen = new Set();
  for (const row of el.cfgList.querySelectorAll('.cfg-row')) {
    const path = row.querySelector('.cfg-path').value.trim();
    if (!path) continue;
    const key = path.toLowerCase().replace(/[\\/]+$/, '');
    if (seen.has(key)) { toast('有重复目录：' + path); return null; }
    seen.add(key);
    const ta = row.querySelector('.cfg-excl-txt');
    const exclude = (ta ? ta.value : '').split(/[\r\n]+/)
      .map((s) => s.trim()).filter(Boolean);
    roots.push({ path, folder_author: row.querySelector('.cfg-fa').value,
                 exclude });
  }
  return roots;
}

function bindCfg() {
  el.cfgAdd.onclick = () => {
    el.cfgList.insertAdjacentHTML('beforeend', cfgRowHTML());
    const rows = el.cfgList.querySelectorAll('.cfg-row');
    const last = rows[rows.length - 1];
    if (last) last.querySelector('.cfg-path').focus();
  };
  el.cfgList.addEventListener('click', async (e) => {
    const del = e.target.closest('.cfg-del');
    if (del) { del.closest('.cfg-row').remove(); return; }
    const tst = e.target.closest('.cfg-excl-test');
    if (tst) {
      // 配了排除却没反应最常见的原因是名字写错一层 / 盘符不同，这里当场把命中的目录列出来
      const row = tst.closest('.cfg-row');
      const path = row.querySelector('.cfg-path').value.trim();
      const exclude = row.querySelector('.cfg-excl-txt').value
        .split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
      const res = tst.parentElement.querySelector('.cfg-excl-res');
      if (!exclude.length) { res.textContent = '还没填规则'; res.className = 'cfg-excl-res warn'; return; }
      tst.disabled = true;
      res.textContent = '检查中…';
      res.className = 'cfg-excl-res';
      try {
        const d = await post('/api/roots/excl_check', { path, exclude });
        if (!d.ok) throw new Error(d.error || '检查失败');
        if (d.n) {
          res.textContent = `命中 ${d.n} 个目录：` + d.hits.join('、') + (d.n > d.hits.length ? ' …' : '');
          res.className = 'cfg-excl-res ok';
        } else {
          res.textContent = '一个都没命中（检查路径 / 目录名对不对）';
          res.className = 'cfg-excl-res warn';
        }
      } catch (err) {
        res.textContent = String(err.message || err);
        res.className = 'cfg-excl-res warn';
      }
      tst.disabled = false;
      return;
    }
    const ex = e.target.closest('.cfg-excl');
    if (ex) {
      const box = ex.parentElement.querySelector('.cfg-excl-box');
      if (!box) return;
      box.hidden = !box.hidden;
      ex.classList.toggle('open', !box.hidden);
      if (!box.hidden) box.querySelector('.cfg-excl-txt').focus();
    }
  });
  // 排除目录文本框随手编辑时同步按钮上的计数
  el.cfgList.addEventListener('input', (e) => {
    if (!e.target.classList.contains('cfg-excl-txt')) return;
    const row = e.target.closest('.cfg-row');
    const btn = row && row.querySelector('.cfg-excl');
    if (!btn) return;
    const n = e.target.value.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean).length;
    btn.classList.toggle('on', n > 0);
    btn.innerHTML = '排除' + (n ? `<b>${n}</b>` : '');
  });
  el.cfgSave.onclick = async () => {
    const roots = cfgCollect();
    if (!roots) return;
    if (!roots.length) return toast('至少要有一个目录');
    el.cfgSave.disabled = true;
    try {
      const d = await post('/api/roots', { roots });
      if (!d.ok) throw new Error('保存失败');
      toast('已保存 ' + roots.length + ' 个目录，开始重扫…');
      await renderCfg();
    } catch (e) {
      toast(String(e.message || e));
    }
    el.cfgSave.disabled = false;
  };
  el.cfgScan.onclick = async () => {
    if (cfgScanning) return;
    try { await post('/api/scan', { force: false }); } catch (e) {}
    pollCfgScan();
  };
  el.cfgScanFull.onclick = async () => {
    if (cfgScanning) return;
    if (!confirm('全量重扫会逐个文件重新比对（慢但彻底，能发现「原地覆盖同名文件」的情况），继续吗？')) return;
    try { await post('/api/scan', { force: true }); } catch (e) {}
    pollCfgScan();
  };
  el.cfgPrune.onclick = async () => {
    if (!confirm('清理失效记录？\n只清「源文件已删除」的索引行、缓存图和失效软链接，不动真实文件。')) return;
    const btn = el.cfgPrune;
    btn.disabled = true;
    btn.textContent = '清理中…';
    try {
      const d = await post('/api/prune', {});
      if (!d.ok) throw new Error(d.error || '清理失败');
      const n = (d.rows || 0) + (d.orphan_thumbs || 0) + (d.links || 0);
      toast(n ? `清掉 ${d.rows || 0} 条失效记录 · ${d.orphan_thumbs || 0} 张缓存图 · ${d.links || 0} 个失效链接`
              : '没有失效的记录');
      loadStats();
      if (S.mode === 'me') { await loadList(true); renderGrid(); }
    } catch (e) {
      toast(String(e.message || e));
    }
    btn.disabled = false;
    btn.textContent = '清理失效记录';
  };
  // 归档目录 / 挂载设置：同一个接口，字段按需带（服务端是部分更新）
  const saveDl = async (body, btn) => {
    btn.disabled = true;
    try {
      const d = await post('/api/dlcfg', body);
      if (!d.ok) throw new Error(d.error || '保存失败');
      await renderCfg();
      toast('已保存');
    } catch (e) {
      toast(String(e.message || e));
    }
    btn.disabled = false;
  };
  el.cfgArchSave.onclick = () => saveDl({
    root: el.cfgArchRoot.value.trim(),
    scan: el.cfgArchScan.checked,
  }, el.cfgArchSave);
  el.cfgDlSave.onclick = () => saveDl({
    quality: el.cfgDlQ.value,
    merge: el.cfgDlMerge.checked,
  }, el.cfgDlSave);
  el.cfgDelSave.onclick = () => saveDl({
    del_no_confirm: el.cfgDelNoConfirm.checked,
  }, el.cfgDelSave);
  el.cfgPlaySave.onclick = () => {
    const on = !!el.cfgHoverPlay.checked;
    const snd = !!(el.cfgHoverSound && el.cfgHoverSound.checked);
    S.hoverPlay = on;
    S.hoverSound = snd;
    el.cfgPlayState.textContent = on
      ? ('已开启：列表卡片悬浮自动播放' + (snd ? '（预览默认出声）' : '（预览默认静音，点播放/喇叭开声）'))
      : '已关闭：悬浮不自动播放';
    return saveDl({ hover_play: on, hover_sound: snd }, el.cfgPlaySave);
  };
}

async function pollCfgScan(initial = false) {
  let st = {};
  try { st = await api('/api/scan'); } catch (e) {}
  if (st.running) {
    cfgScanning = true;
    el.cfgProg.hidden = false;
    el.cfgProgFill.style.width =
      (st.total ? Math.round((st.done / st.total) * 100) : 0) + '%';
    el.cfgProgTxt.textContent =
      (st.phase || '扫描中') + ' ' + (st.done || 0) + '/' + (st.total || 0);
    el.cfgScanState.textContent = '扫描中…';
    el.cfgScan.disabled = el.cfgScanFull.disabled = true;
    if (!cfgTimer) cfgTimer = setInterval(pollCfgScan, 800);
    return;
  }
  cfgScanning = false;
  if (cfgTimer) { clearInterval(cfgTimer); cfgTimer = null; }
  el.cfgScan.disabled = el.cfgScanFull.disabled = false;
  el.cfgProg.hidden = true;
  if (initial) {
    el.cfgScanState.textContent = st.started
      ? '上次：新增 ' + (st.added || 0) + ' · 更新 ' + (st.updated || 0) + ' · 跳过 ' + (st.skipped || 0)
      : '还没扫过';
    return;
  }
  // 刚扫完（点按钮触发的）：报结果
  if (st.error) {
    el.cfgScanState.textContent = '';
    toast('扫描出错：' + st.error);
    return;
  }
  el.cfgScanState.textContent =
    '上次：新增 ' + (st.added || 0) + ' · 更新 ' + (st.updated || 0) + ' · 跳过 ' + (st.skipped || 0);
  if (st.added || st.updated) {
    toast(st.force ? '全量重扫完成：' + (st.total || 0) + ' 个文件，新增 ' + (st.added || 0)
                   : '新增 ' + (st.added || 0) + ' 个视频，补了 ' + (st.filled || 0) + ' 位作者资料');
    loadStats();
    if (S.mode === 'me') {
      if (S.meTab === 'follow') await loadFollow();
      else await loadList(true);
      renderGrid();
    }
  } else {
    toast('没有发现新视频');
  }
}

async function loadFollow() {
  try {
    const d = await api('/api/following?limit=500&sort=' + sortOf('follow') +
      '&dir=' + dirOf('follow', sortOf('follow')));
    S.follow = d.items || [];
  } catch (e) {
    S.follow = [];
  }
}

function followCardHTML(a) {
  const m = [
    a.follower ? fans(a.follower) + ' 粉丝' : '',
    a.n ? a.n + ' 个作品' : '',
    a.ip_loc ? 'IP属地：' + a.ip_loc : '',
  ].filter(Boolean).join(' · ');
  return `<div class="author-card" data-author="${esc(a.author)}">
    <img class="ava" src="/avatar/${encodeURIComponent(a.author)}.svg?v=${a.ts || 0}" alt="" />
    <div class="info">
      <div class="n">${esc(a.nickname || a.author)}</div>
      <div class="m">${esc(m)}${a.dy_id ? ' · ' + esc(a.dy_id) : ''}</div>
    </div>
    <button class="mini ghost" data-unfollow="${esc(a.author)}">已关注</button>
  </div>`;
}

/* 搜索结果里的作者卡片（综合页顶部 / 作者页签） */
function searchAuthorCardHTML(a) {
  const name = a.nickname || a.author;
  const meta = [
    a.follower ? fans(a.follower) + ' 粉丝' : '',
    a.n ? a.n + ' 个作品' : (a.img ? a.img + ' 张纯图' : ''),
    a.ip_loc ? 'IP属地：' + a.ip_loc : '',
  ].filter(Boolean).join(' · ');
  const note = (a.note || '').trim();
  return `<div class="author-card" data-author="${esc(a.author)}">
    <img class="ava" src="/avatar/${encodeURIComponent(a.author)}.svg?v=${a.at || 0}" alt="" />
    <div class="info">
      <div class="n">${esc(name)}</div>
      <div class="m">${esc(meta)}${a.dy_id ? ' · ' + esc(a.dy_id) : ''}</div>
      ${note ? `<div class="m note" title="备注：${esc(note)}">备注：${esc(note)}</div>` : ''}
    </div>
    ${a.nickname
      ? '<span class="tick">已核对</span>'
      : (!a.n && a.img)
        ? '<span class="tick unk" title="只有图片、没有视频作品：点开作者页的「纯图」标签看">纯图</span>'
        : (a.fail
          ? `<span class="tick bad" data-retry="${esc(a.author)}" title="${esc(a.fail_reason || '')}">待人工</span>`
          : (a.review
            ? `<span class="tick wait" title="${esc(a.review_reason || '游客接口没查到')}">待细查</span>`
            : `<span class="tick unk" data-claim="${esc(a.author)}" title="还没对上抖音号，点这里手填或搜索归档">未知 · 归档</span>`))}
  </div>`;
}

/* 作者页头部资料的来源：一律以 /api/author/info 为准（独立于作品列表）。
   以前从作品列表第一条借资料，「仅本号」筛出 0 条时整块信息跟着消失、
   切到没作品的关联号时还挂着上一个人的资料 —— 都是这个依赖闹的。 */
function heroBase() {
  if (S.mode === 'author') return S.authorInfo || S.list[0] || {};
  return S.list[0] || {};
}

/* ── 历史签名集（签名被更新后留下的旧签名）──
   save_profile 在签名被新值替换时把旧签名记进 profile_sigs（不设上限），
   /api/author/info 带 sig_hist（ts 倒序）。作者页签名旁的「历史签名 N」按钮
   展开浮层列出 当前 + 历史，点某条只切换查看（S.sigHistView），不改库。 */
function sigTsText(ts) {
  ts = Number(ts) || 0;
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}`;
}
function sigHistList() {
  const it = heroBase() || {};
  const cur = String(it.signature || '').trim();
  // 历史签名（不含跟当前重复的那条；老库/后端已过滤，这里再兜一层）
  const hist = (Array.isArray(it.sig_hist) ? it.sig_hist : [])
    .filter((x) => x && String(x.sig || '').trim() && String(x.sig).trim() !== cur)
    .map((x) => ({ sig: String(x.sig).trim(), ts: Number(x.ts) || 0 }));
  return { cur, hist };
}
function sigHistPopEl() { return document.getElementById('sigHistPop'); }
function closeSigHist() {
  const pop = sigHistPopEl();
  if (pop) pop.hidden = true;
  const b = document.getElementById('ahSigHist');
  if (b) b.classList.remove('open');
}
function openSigHist() {
  if (S.mode !== 'author') return;
  const { cur, hist } = sigHistList();
  if (!cur && !hist.length) return;
  let pop = sigHistPopEl();
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'sigHistPop';
    pop.className = 'sig-hist-pop';
    pop.hidden = true;
    document.body.appendChild(pop);
    pop.addEventListener('click', (e) => {
      const row = e.target.closest('.shp-item');
      if (!row) return;
      const i = Number(row.dataset.i);
      const hs = sigHistList().hist;
      S.sigHistView = (i >= 0 && hs[i]) ? hs[i].sig : '';
      closeSigHist();
      renderGrid();
    });
  }
  const btn = document.getElementById('ahSigHist');
  if (pop.hidden === false && btn && btn.classList.contains('open')) { closeSigHist(); return; }
  const view = (S.sigHistView && hist.some((x) => x.sig === S.sigHistView)) ? S.sigHistView : '';
  const row = (i, sig, ts, tag) => {
    const on = i < 0 ? !view : view === sig;
    return `<div class="shp-item${on ? ' on' : ''}" data-i="${i}">
      <div class="shp-meta"><span class="shp-tag">${tag}</span>${
        ts ? `<span>${sigTsText(ts)}</span>` : ''}${on ? '<b>正在查看</b>' : ''}</div>
      <div class="shp-txt">${esc(sig || '（当前没有签名）')}</div>
    </div>`;
  };
  let html = `<div class="shp-head">签名历史<span>共 ${hist.length + (cur ? 1 : 0)} 条 · 点一条切换查看（不改库里当前签名）</span></div><div class="shp-list">`;
  if (cur) html += row(-1, cur, 0, '当前签名');
  hist.forEach((x, i) => { html += row(i, x.sig, x.ts, '历史签名'); });
  html += '</div>';
  pop.innerHTML = html;
  pop.hidden = false;
  pop.style.visibility = 'hidden';
  if (btn) {
    const r = btn.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = Math.min(r.left, innerWidth - pw - 12);
    left = Math.max(12, left);
    let top = r.bottom + 6;
    if (top + ph > innerHeight - 12) top = Math.max(12, r.top - ph - 6);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    btn.classList.add('open');
  }
  pop.style.visibility = '';
}
/* 点浮层外面关掉（点「历史签名」按钮本身除外，交给按钮 onclick 做开关切换） */
document.addEventListener('pointerdown', (e) => {
  const pop = sigHistPopEl();
  if (!pop || pop.hidden) return;
  const t = e.target;
  if (pop.contains(t)) return;
  if (t && t.closest && t.closest('#ahSigHist')) return;
  closeSigHist();
}, true);

function authorHeroHTML() {
  const it = heroBase();
  const name = showName(it);
  // 改过号的账号：显示新号（new_id），后面挂淡色徽章备注旧号（old_id → new_id）；
  // 没改过的：文件名最左边那串 > 接口抓到的 > key 本身。
  const newid = (it.new_id || '').trim();
  // 注销号接口里什么号都不给（dy_id/short_id 全空），退回 key —— key 本身就是抖音号
  const dyid = newid || ((it.douyin || '').trim() || (it.show_dy || it.dy_id || '').trim())
    || (it.gone ? (it.author || '').trim() : '');
  const stats = [
    ['关注', bigNum(it.following)],
    ['粉丝', bigNum(it.follower)],
    ['获赞', bigNum(it.likes)],
  ];
  const statHTML = stats
    .map(([k, v], i) =>
      `${i ? '<i class="ah-div"></i>' : ''}
       <div class="ah-stat"><span>${k}</span><b>${esc(v)}</b></div>`)
    .join('');

  const idKv = `抖音号：${dyid ? esc(dyid) : '—'}`;
  const meta = [`<span class="kv">${idKv}</span>`];
  // 旧号两种记法：old_id（key 已迁成新号） / dy_id≠new_id（key 还是旧号的老记法）。
  // 都是「同一个号改过名」，**不是另一个账号** —— 千万别再往「同人异号」里塞。
  const oldid = (it.old_id || '').trim();
  if (oldid && oldid !== dyid) {
    meta.push(`<span class="ah-badge oldid" title="账号改过抖音号，这是改号前的旧号">旧号 ${esc(oldid)}</span>`);
  } else if (newid && (it.dy_id || '').trim() && (it.dy_id || '').trim() !== newid) {
    meta.push(`<span class="ah-badge oldid" title="账号改过抖音号，这是旧号">旧号 ${esc((it.dy_id || '').trim())}</span>`);
  }
  // 空账号：关联/切号进来但还没抓过资料（has_profile 只有 /api/author/info 才给）
  if (S.mode === 'author' && it.has_profile === false) {
    meta.push('<span class="ah-badge wait" title="这个号还没抓资料：点头像行的「补全资料」用游客接口抓">空账号 · 待抓取</span>');
  }
  if (it.gone) {
    // 封号与注销都会置 gone=1，用 reason 区分徽章：封号主页还能进、留残影
    if (/封/.test(it.fail_reason || '')) {
      meta.push('<span class="ah-badge banned" title="抖音线上已封号：主页可打开但显示封禁提示，作品与资料部分不可见">线上已封号</span>');
    } else {
      meta.push('<span class="ah-badge gone" title="抖音线上已注销：主页接口返回「账号已经注销」，作品与资料均不可见">线上已注销</span>');
    }
  }
  if (!it.gone && (it.secret || /私密/.test(it.fail_reason || ''))) {
    // 私密账号：号对得上、主页能开，但没关注看不到内容，分享面板里没有「分享名片」，
    // 所以拿不到 sec_uid。账号本身还活着，不能挂成「已注销/已封号」。
    // 权威判据是接口的 user.secret（2026-11-19 之前只认 fail_reason 文案，
    // 110577515. 这种「关注了才看得到」的号抓全资料后没留文案 → 标签丢了）。
    meta.push('<span class="ah-badge priv" title="抖音线上私密账号：没关注看不到内容，所以接口显示 0 作品是正常的；分享面板里也没有「分享名片」">私密账号</span>');
  }
  if (it.nf) {
    meta.push('<span class="ah-badge fail" title="人工标记：查无此号——批量补全、补缺字段、待补计数都不再包含这个号（人工补全弹窗里可取消）">人工查无</span>');
  }
  if (!it.nf && it.review) {
    meta.push('<span class="ah-badge wait" title="' + esc(it.review_reason || '游客接口没查到') + '">待细查</span>');
  }
  if (!it.nf && it.fail) {
    const why = it.fail_reason || '';
    // 封号 / 注销 / 私密 上面已经各挂了专门徽章，失败位再挂一遍就是同一件事说两遍
    if (!it.gone && !it.secret && !/私密/.test(why)) {
      if (!it.nickname) {
        // 连人都没对上号 —— 这才是真的「待人工」
        meta.push('<span class="ah-badge fail" title="' + esc(why || '自动补全没抓到') +
          '">待人工</span>');
      } else if (/未公开 IP 属地/.test(why)) {
        // 资料已经全抓到了，只差抖音本身不公开的那一个字段
        // （以前跟右上角「已核对」同时挂 —— 2026-11-19 84465881）
        meta.push('<span class="ah-badge" title="抖音对部分账号不公开 IP 属地，接口本身就不返回这个字段；资料其余部分已抓全，不需要人工处理">IP属地未公开</span>');
      } else {
        // 有昵称 = 人已经核对上了，只是某次补字段没成（空响应/风控/抖动）。
        // 不能说成「待人工」，那是「还没对上人」的意思（2026-11-19 325822914）
        meta.push('<span class="ah-badge" title="' + esc(why || '上次补字段没成功') +
          ' · 资料主体已抓全，点右上「重新抓取资料」可再试一次">资料待补</span>');
      }
    }
  }
  if (it.ip_loc) meta.push(`<span class="kv">IP属地：${esc(it.ip_loc)}</span>`);
  // 年龄只有「真填了」才显示：抖音未公开时接口给的是 -1，以前 `if (it.age)` 把 -1
  // 当成真值，作者页直接渲染出「-1岁」。负数和 0 一律不展示。
  // 性别单独判断：没公开年龄但填了性别的，也要出 ♀/♂（以前整块被 age>0 挡住）。
  // 兼容老数据的中文写法（男/女），其余一律当未知。
  {
    const gs = String(it.gender || '').toLowerCase();
    const g = (gs === 'female' || gs === '女') ? 'female'
      : (gs === 'male' || gs === '男') ? 'male' : '';
    const sym = g === 'female' ? '♀' : g === 'male' ? '♂' : '';
    const ageTxt = it.age > 0 ? `${it.age}岁` : '';
    if (sym || ageTxt) {
      const tip = sym ? ` title="性别：${g === 'female' ? '女' : '男'}"` : '';
      meta.push(`<span class="ah-badge ${g}"${tip}>${
        sym ? `<i class="sex-i">${sym}</i>` : ''}${ageTxt}</span>`);
    }
  }
  if (it.city) meta.push(`<span class="ah-badge">${esc(it.city)}</span>`);

  const curSig = String(it.signature || '').trim();
  const sigH = (Array.isArray(it.sig_hist) ? it.sig_hist : [])
    .filter((x) => x && String(x.sig || '').trim() && String(x.sig).trim() !== curSig);
  // 正在查看的历史签名（点历史条目切过去看；只切换显示、不改库）
  let viewSig = curSig, viewTs = 0;
  if (S.sigHistView) {
    const hit = sigH.find((x) => String(x.sig).trim() === S.sigHistView);
    if (hit) { viewSig = String(hit.sig).trim(); viewTs = Number(hit.ts) || 0; }
    else S.sigHistView = '';
  }
  let descHTML = '';
  if (viewSig || sigH.length) {
    const isHist = viewTs > 0;
    const longSig = viewSig.length > 140;
    descHTML = `<div class="ah-desc">
      <span class="ah-sig-txt">${esc(longSig ? viewSig.slice(0, 140) : (viewSig || '（当前没有签名）'))}</span>${
        longSig ? '<span class="more" id="ahMore">更多</span>' : ''}${
        isHist ? `<span class="ah-sig-flag" title="正在查看历史签名（只切换显示，不改库里的当前签名）">历史签名 · ${sigTsText(viewTs)}<a id="ahSigBack">回当前</a></span>` : ''}${
        sigH.length ? `<button class="ah-sighist" id="ahSigHist" title="查看这个作者用过的历史签名（含当前）">历史签名 ${sigH.length}</button>` : ''}
    </div>`;
  }

  const done = !!it.nickname;
  const followed = !!(it.followed || S.follow.some((x) => x.author === S.author));
  const bg = (it.bg || '').trim();
  // 背景图不再塞在这个容器里（那样顶边会被页面滚动容器裁掉，永远够不到搜索框那一行），
  // 改成独立的 fixed 层 #ahBg，由 syncAhBg() 按 hero 的实际 rect 摆位。
  return `<div class="ah-head${bg ? ' has-bg' : ''}">
  <div class="author-hero">
    <img class="ah-ava" src="${avaURL(it)}" alt="" />
    <div class="ah-main">
      <div class="ah-name">${esc(name)}${it.verify
        ? `<span class="ah-verify" title="${esc(it.verify)}">${esc(it.verify)}</span>` : ''}</div>
      ${(it.note || '').trim()
        ? `<div class="ah-note" title="人工备注（人工补全弹窗里改）：顶部搜索/作者筛选都能按它搜到">备注：${esc(it.note)}</div>` : ''}
      <div class="ah-stats">${statHTML}</div>
      <div class="ah-meta">${meta.join('')}</div>
      <div class="ah-ids" id="ahIds" hidden></div>
      ${descHTML}
    </div>
    <div class="ah-side">
      <div class="ah-dybtns">
        <button class="dy-btn ${followed ? 'off' : 'on'}" id="ahFollow">
          <span>${followed ? '已关注' : '关注'}</span>
        </button>
        <button class="dy-btn ghost" id="ahWatch" title="把这个号加进「待更新」队列：回头在侧栏『待更新』里点开，同时开线上主页和本地主页看新作品"><span>${(S.watch || []).some((x) => x.author === S.author) ? '已在待更新' : '加入追更'}</span></button>
      </div>
      <div class="ah-tools">
        <div class="ah-tool-row">
          <button class="ah-btn ghost" id="ahSame"
            title="拿这个号在磁盘上的目录去 Drecall 逐帧比对，找出库里跟它多处相似的其它目录 —— 搬运号、二创号、同一个人的小号都会命中，并进「同人异号」要你自己点">
            <svg class="i"><use href="#i-user"/></svg>
            <span>找同源作者</span>
          </button>
          <button class="ah-btn ghost ${done ? 'done' : ''}" id="ahEnrich">
            <svg class="i"><use href="#i-dl"/></svg>
            <span>${done ? '重新抓取资料' : '补全资料'}</span>
          </button>
          <button class="ah-btn danger" id="ahDel" title="删除这个账号：作品文件进回收站 + 库里这个人的全部记录（不可撤销，可在回收站还原文件）">
            <svg class="i"><use href="#i-trash"/></svg>
            <span>删除</span>
          </button>
        </div>
        <div class="ah-tool-row">
          ${it.sec_uid ? `<button class="ah-btn ghost" id="ahOpenDy">
            <svg class="i"><use href="#i-out"/></svg>
            <span>在抖音打开</span>
          </button>` : ''}
          <button class="ah-btn ghost" id="ahManual">
            <svg class="i"><use href="#i-gear"/></svg>
            <span>人工补全</span>
          </button>
          ${((S.authorTab || 'local') === 'local' || S.authorTab === 'img')
            ? `<button class="ah-btn ghost" id="ahMove"
            title="${S.authorTab === 'img'
              ? '多选纯图 → 文件移到归档目录下指定用户的文件夹（没有就新建），文件名不改；选「自己」就是归档到自己名下'
              : '多选作品 → 文件移到归档目录下指定用户的文件夹（没有就新建），文件名不改；选「自己」就是归档到自己名下'}">
            <svg class="i"><use href="#i-out"/></svg>
            <span>批量移档</span>
          </button>` : ''}
        </div>
      </div>
    </div>
  </div>
  <div class="ah-tabs">
    <button class="tab ${S.authorTab === 'local' ? 'on' : ''}" data-atab="local">
      <b>作品</b><span>${S.total || 0}</span>
    </button>
    <button class="tab ${S.authorTab === 'dy' ? 'on' : ''}" data-atab="dy"
      ${it.sec_uid ? '' : 'disabled title="先补全资料拿到 sec_uid，才能拉抖音作品"'}>
      <b>抖音作品</b><span>${it.works || 0}</span>
    </button>
    <button class="tab ${S.authorTab === 'img' ? 'on' : ''}" data-atab="img"
      title="号目录下不入库的孤立图片（老下载器「号 (N).jpg」命名，播放页不收录）">
      <b>纯图</b>${S.pureImgs && S.pureImgs.author === S.author ? `<span>${pvItems().length}</span>` : ''}
    </button>
    <div class="sp"></div>
    ${S.authorTab === 'local' ? authorFiltersHTML() : ''}
    ${authorPinHTML()}
  </div>
</div>`;
}

/* 作者页作品列表的过滤下拉：排序 / 已点赞·已收藏 / 收藏夹 / 更多条件筛选 */
function authorFiltersHTML() {
  const mark = S.authorMark || '';
  const markSel = `<select class="sort-sel" id="ahMark" title="只看已点赞 / 已收藏的作品">
    <option value="" ${mark === '' ? 'selected' : ''}>全部作品</option>
    <option value="liked" ${mark === 'liked' ? 'selected' : ''}>已点赞</option>
    <option value="fav" ${mark === 'fav' ? 'selected' : ''}>已收藏</option>
  </select>`;
  let collSel = '';
  if (mark === 'fav') {
    const cur = String(S.authorColl || '');
    const opts = [
      `<option value="" ${cur === '' ? 'selected' : ''}>全部收藏夹</option>`,
      `<option value="0" ${cur === '0' ? 'selected' : ''}>未分类</option>`,
    ].concat(S.collections.map((c) =>
      `<option value="${c.id}" ${cur === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`));
    collSel = `<select class="sort-sel" id="ahColl" title="按收藏夹筛选">${opts.join('')}</select>`;
  }
  return `<input class="ah-q" id="ahFname" type="text" placeholder="搜文件名" autocomplete="off"
      spellcheck="false" value="${esc(S.authorFname || '')}"
      title="按文件名搜索（输入即筛；回车立即生效，Esc 清空）" />`
    + rootSelHTML()
    + sortSelHTML('videos') + markSel + collSel + afButtonHTML() + afPanelHTML();
}

/* 作者页作品区的「根目录」下拉：选项 = 这个号实际有作品的根目录分布（videos.root），
   来自 /api/roots/used?author=&scope= —— 不是配置里写死的 roots 清单：
   · 没作品的根不显示（空数据源不占位）；
   · 归档根 / 后加的其它根 / 库里残留的老根名，只要有作品就自动出现；
   · 按 作者+scope 缓存，换号/移档后重新拉；回来只刷新这个 select（不动焦点和其它控件）。 */
let rootsUsedCache = null;   // { key, list:[{root, n}] }
function rootsUsedKey() { return (S.author || '') + '|' + (S.authorScope || 'all'); }
function rootUsedList() {
  if (!rootsUsedCache || rootsUsedCache.key !== rootsUsedKey()) return [];
  return (rootsUsedCache.list || []).filter((r) => r && r.root && r.n > 0);
}
function rootSelHTML() {
  const cur = S.authorRoot || '';
  const list = rootUsedList();
  const names = list.map((r) => r.root);
  if (cur && !names.includes(cur)) names.push(cur);   // 选着的根被移空/不在当前号：保留一项，能看出在筛
  const opts = names.map((n) => {
    const it = list.find((r) => r.root === n);
    return `<option value="${esc(n)}"${cur === n ? ' selected' : ''}>${esc(n)}${it ? ' (' + it.n + ')' : ''}</option>`;
  }).join('');
  return `<select class="sort-sel" id="ahRoot" title="按作品实际所在的根目录筛选（只列这个号有作品的根）">`
    + `<option value=""${cur === '' ? ' selected' : ''}>全部根目录</option>` + opts + `</select>`;
}
async function ensureRootNames(force) {
  const key = rootsUsedKey();
  if (!force && rootsUsedCache && rootsUsedCache.key === key) return rootsUsedCache.list;
  const qs = `author=${encodeURIComponent(S.author || '')}&scope=${encodeURIComponent(S.authorScope || 'all')}`;
  const d = await api('/api/roots/used?' + qs).catch(() => null);
  if (d && d.ok) {
    rootsUsedCache = { key, list: (d.roots || []).filter((r) => r && r.root && r.n > 0) };
  } else if (!rootsUsedCache || rootsUsedCache.key !== key) {
    rootsUsedCache = { key, list: [] };
  }
  const sel = document.getElementById('ahRoot');
  if (sel && S.mode === 'author' && (S.authorTab || 'local') === 'local' && rootsUsedKey() === key) {
    const cur = S.authorRoot || '';
    const list = rootsUsedCache.list;
    const names = list.map((r) => r.root);
    if (cur && !names.includes(cur)) names.push(cur);
    sel.innerHTML = `<option value="">全部根目录</option>`
      + names.map((n) => {
        const it = list.find((r) => r.root === n);
        return `<option value="${esc(n)}"${cur === n ? ' selected' : ''}>${esc(n)}${it ? ' (' + it.n + ')' : ''}</option>`;
      }).join('');
    sel.value = cur;
  }
  return rootsUsedCache.list;
}

/* ─────────── 「筛选」面板：关键字 / 日期区间 / 点赞 / 时间 / 归档 / 大小 / 作品id ─────────── */
// dfrom/dto = 指定日期区间（YYYY-MM-DD，含首尾）。和「时间」快捷档互斥（选了一个就清另一个）。
// alb 图文 / seen 看过 / alt 多号共有 / nt 有发布时间 —— 这几个是 2026-11-21 加的「更多条件」。
// 后端 q_items 里这些条件**不依赖 mode**，所以作者页和推荐页共用同一套控件、同一套 SQL。
const AF_KEYS = ['kw', 'dg', 'age', 'arch', 'mb', 'aw', 'dfrom', 'dto', 'alb', 'seen', 'alt', 'nt'];
const AF_DEF = { kw: '', dg: '', age: '', arch: '', mb: '', aw: '',
                 dfrom: '', dto: '', alb: '', seen: '', alt: '', nt: '' };

/* 面板描述：状态桶（S 上的键）/ 展开标记 / 元素 id。
   作者页那套 id（ahFilter、ahFilterPop、af*）是历史命名，**保持不变** —— 样式表、
   探针、书签都在用；推荐页用 rhFilter / rhFilterPop / rf*，两套互不干扰。 */
const AF_AUTHOR = { bag: 'authorF', open: 'afOpen', btn: 'ahFilter',
                    pop: 'ahFilterPop', inp: 'af' };
const AF_REC = { bag: 'recF', open: 'rfOpen', btn: 'rhFilter',
                 pop: 'rhFilterPop', inp: 'rf' };

function afBag(p) {
  const d = p || AF_AUTHOR;
  if (!S[d.bag]) S[d.bag] = Object.assign({}, AF_DEF);
  // 老版本缓存里没有新键：补齐，否则 f[k] 是 undefined 会拼出 "undefined"
  Object.keys(AF_DEF).forEach((k) => { if (S[d.bag][k] == null) S[d.bag][k] = ''; });
  return S[d.bag];
}
function afState() { return afBag(AF_AUTHOR); }        // 兼容老调用点（历史还原 / 重置）
function afCountIn(f) {
  // 日期区间只算一条（起止是一件事），其它键各算一条
  const ds = (f.dfrom || f.dto) ? 1 : 0;
  return ds + AF_KEYS.filter((k) => k !== 'dfrom' && k !== 'dto' && f[k]).length;
}
function afButtonHTML(p) {
  const d = p || AF_AUTHOR;
  const n = afCountIn(afBag(d));
  return `<button class="af-btn ${S[d.open] ? 'open' : ''} ${n ? 'on' : ''}" id="${d.btn}"
     title="条件筛选：日期区间 / 关键字 / 点赞数 / 时间 / 图文 / 看过 / 多号 / 归档 / 文件大小 / 作品id">
     <svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
       <path d="M3 6h18M7 12h10M10 18h4"/></svg>
     <span>筛选</span>${n ? `<b>${n}</b>` : ''}</button>`;
}
function afSeg(f, key, opts) {
  const cur = f[key] || '';
  return `<div class="af-seg">${opts.map(([v, txt]) =>
    `<button data-af="${key}" data-av="${v}" class="${cur === v ? 'on' : ''}">${txt}</button>`).join('')}</div>`;
}
function afPanelHTML(p) {
  const d = p || AF_AUTHOR;
  const f = afBag(d);
  const P = d.inp;
  const range = !!(f.dfrom || f.dto);
  const rows = [
    ['点赞', afSeg(f, 'dg', [['', '全部'], ['0', '无赞'], ['1k', '<1千'], ['10k', '1千-1万'],
      ['100k', '≥1万']])],
    ['时间', afSeg(f, 'age', [['', '全部'], ['7', '近7天'], ['30', '近30天'], ['90', '近3月'],
      ['365', '近1年'], ['old', '1年前']])],
    ['图文', afSeg(f, 'alb', [['', '全部'], ['1', '图文'], ['0', '非图文']])],
    ['看过', afSeg(f, 'seen', [['', '全部'], ['1', '看过'], ['0', '没看过']])],
    ['多号', afSeg(f, 'alt', [['', '全部'], ['1', '多号共有'], ['0', '只有一个号']])],
    ['发布时', afSeg(f, 'nt', [['', '全部'], ['1', '有'], ['0', '无']])],
    ['归档', afSeg(f, 'arch', [['', '全部'], ['1', '在归档目录'], ['0', '不在']])],
    ['大小', afSeg(f, 'mb', [['', '全部'], ['10', '<10M'], ['100', '10-100M'], ['gt100', '≥100M']])],
    ['作品id', afSeg(f, 'aw', [['', '全部'], ['1', '有'], ['0', '无']])],
  ].map(([k, v]) => `<div class="af-row"><i>${k}</i>${v}</div>`).join('');
  return `<div class="af-pop" id="${d.pop}" ${S[d.open] ? '' : 'hidden'}>
    <div class="af-head">
      <b>筛选作品</b>
      <button class="af-reset" id="${P}Reset">重置</button>
    </div>
    <div class="af-row"><i>关键字</i>
      <input id="${P}Kw" class="af-kw" type="text" placeholder="标题 / 文件名里的字" value="${esc(f.kw || '')}" spellcheck="false" />
    </div>
    <div class="af-row"><i>日期</i>
      <div class="af-dates">
        <input class="af-date" id="${P}From" type="date" data-afdate="dfrom" value="${esc(f.dfrom || '')}" title="起始日期（含当天）" />
        <span class="af-dash">至</span>
        <input class="af-date" id="${P}To" type="date" data-afdate="dto" value="${esc(f.dto || '')}" title="结束日期（含当天）" />
        ${range ? `<button class="af-clear" id="${P}ClearDate" title="清掉日期区间">×</button>` : ''}
      </div>
    </div>
    ${rows}
    <div class="af-tip">日期区间和「时间」快捷档二选一，选了日期会自动清掉快捷档（反之亦然）。${
      range ? '当前只列这个区间里的作品。' : ''}时间基准跟着顶部「时间用发布」开关：
      开着按文件名里的发布时间，关掉按文件属性时间；没有发布时间的作品回落文件时间。</div>
  </div>`;
}

/* 同人异号：文件名里带过多个抖音号（老下载器把同一个人的几个号合并下载）+
   用户手动加的关联账号，主页上方一个**同级下拉框**切换（组内含当前号自己，
   从组里任何一号进去看到的都是同一份列表）。作品按归属筛（全部 / 仅本号 / 共有）。
   数据来自 /api/author/links。只有组里真的有别的号才显示这一行 ——
   单号作者摆一行「同人异号」纯属冗余（用户原话：太难看），
   ＋挪进了「人工补全」弹窗。结果按作者缓存，筛作品/翻页不再重复请求。 */
let linksCache = { author: '', data: null };

/* 目标号是否和当前号是同一个人（同人异号组内）——
   用已缓存的关联号列表判断；没缓存 / 组里只有自己 → 不算同人。
   前进/后退在组内换号时保持筛选选项用。 */
function samePersonGroup(id) {
  const items = (linksCache.data && linksCache.data.items) || [];
  return items.length > 1 && items.some((x) => x.id === id);
}

async function loadLinks(force = false) {
  const box = document.getElementById('ahIds');
  if (!box || S.mode !== 'author' || !S.author) return;
  if (!force && linksCache.author === S.author && linksCache.data) {
    renderLinks(box, linksCache.data);
    return;
  }
  const d = await api('/api/author/links?author=' + encodeURIComponent(S.author))
    .catch(() => null);
  if (!d || S.mode !== 'author' || document.getElementById('ahIds') !== box) return;
  linksCache = { author: S.author, data: d };
  renderLinks(box, d);
}

function renderLinks(box, d) {
  const items = d.items || [];
  // 同级下拉：当前号自己也在列表里（后端 cur 标记），组里只有自己一个号就不显示这行
  if (items.length <= 1) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const opts = items.map((x) => {
    const who = x.label || x.id;
    const nick = x.nickname ? ` · ${x.nickname}` : '';
    // 改过名的那一号把旧号一起写出来（「这一个是新号，旧号是 xxx」），
    // 旧号自己**不会**单独占一项 —— 它们是同一个账号。
    const old = x.old ? ` · 旧号 ${x.old}` : '';
    const tip = x.alias && x.alias !== x.id ? `（资料挂在 ${x.alias} 名下）` : '';
    return `<option value="${esc(x.id)}"${x.cur ? ' selected' : ''}` +
      ` title="${esc(who)}${esc(old)}${esc(tip)} · ${x.n} 个作品">${esc(who + nick + old)}（${x.n}）</option>`;
  }).join('');
  box.innerHTML = `<span class="ah-id-cap">同人异号</span>
    <select class="ah-idsel" id="ahIdSel" title="同一个人的几个号，都是同级 —— 选一个就切到那个号的主页">
      ${opts}
    </select>
    <select class="ah-scope" id="ahScope" title="作品范围：全部 = 本号 + 关联号 + 共有；仅本号 = 只看这个号自己的；共有 = 文件名里带过多个号（几个号合并下载的老文件）">
      <option value="all">全部</option>
      <option value="mine">仅本号</option>
      <option value="shared">共有</option>
    </select>
    <button class="ah-unlink" id="ahUnlink" title="把当前这个号从同人异号组里分出去（其它号保持原样，作品/文件/资料不动；点一下直接断开）">断开关联</button>`;
  const sel = document.getElementById('ahIdSel');
  if (sel) {
    // 只在真换了号时跳；点回当前号（值没变）不触发 onchange，无需处理。
    // keep=true：同人异号切换，「仅本号」等筛选选项保持，换主页（别的作者）才清
    sel.onchange = () => { if (sel.value && sel.value !== S.author) goAuthor(sel.value, true); };
  }
  const ulBtn = document.getElementById('ahUnlink');
  if (ulBtn) ulBtn.onclick = () => dyAuthorUnlink(ulBtn);
  const scopeSel = document.getElementById('ahScope');
  if (scopeSel) {
    scopeSel.value = S.authorScope || 'all';
    scopeSel.onchange = () => {
      S.authorScope = scopeSel.value;
      // 纯图页签：按条目上的归属 s 直接筛（不用重拉接口），但同一页的作品列表
      // 也要跟着 scope 刷新，切回「作品」才不会是旧范围；大图浮层/多选一并收掉，
      // 免得选中了被筛掉的图。
      if (S.mode === 'author' && S.authorTab === 'img') {
        pvClose();
        if (S.pick) { S.pick = null; S.pickAuthor = ''; S.pickTab = ''; syncPickBar(); }
      }
      loadList(true).then(renderGrid);
    };
  }
}

/* ───────────── 断开关联（2026-12-26 改口径：一键分离当前号） ─────────────
   入口：作者主页「同人异号」下拉旁的「断开关联」按钮（组里 >1 个号才出现）。
   用户口径：点一下直接把**当前这个号**从同人异号组里分离出去，不弹管理窗、不再选目标。
   语义：当前号与组内每个号的关系全断；组里其它号之间原有的关联原样保留；
   文件和资料一律不动；机器推的边断开后后端记阻断，扫描重建不会连回去。
   分离后组里只剩自己 → renderLinks 把整行（含本按钮）收起来。 */
let _unlinkBusy = false;
async function dyAuthorUnlink(btn) {
  const who = S.author;
  if (!who || S.mode !== 'author' || _unlinkBusy) return;
  const others = ((linksCache.data && linksCache.data.items) || []).filter((x) => !x.cur);
  if (!others.length) return;
  _unlinkBusy = true;
  if (btn) { btn.disabled = true; btn.textContent = '断开中…'; }
  try {
    const d = await post('/api/dy/author/unlink', { author: who })
      .catch((e) => ({ ok: false, error: String(e) }));
    if (!d || !d.ok) {
      toast((d && d.error) || '断开失败', 4000);
      return;
    }
    toast(`已把「${who}」从同人异号组分离（断开 ${others.length} 个关联号）`);
    linksCache = { author: '', data: null };
    if (S.mode === 'author' && S.author === who) {
      const nd = await api('/api/author/links?author=' + encodeURIComponent(who)).catch(() => null);
      if (nd && S.mode === 'author' && S.author === who) {
        linksCache = { author: who, data: nd };
        const box = document.getElementById('ahIds');
        if (box) renderLinks(box, nd);
      }
      loadAuthorInfo();
      loadList(true).then(renderGrid);
    }
  } finally {
    _unlinkBusy = false;
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '断开关联'; }
  }
}

/* 作者页右上角「删除」：整号删除。
   两步：先 GET 一份清单（作品数/文件数/目录/大小）给用户看，确认后才真删。
   这里**永远**二次确认 —— 不受配置页「播放页删除不需要确认」影响：那个开关管的
   是单条作品，删一个人是几十上百条，误点的代价不一样。
   文件全部进 Windows 回收站（可在回收站还原），库记录一个不留。 */
async function deleteAuthor(a) {
  if (!a) return;
  let plan = {};
  try {
    plan = await post('/api/author/delete', { author: a, dry: true });
  } catch (e) { return toast(String(e.message || e), 5000); }
  if (!plan || !plan.ok) return toast((plan && plan.error) || '读取删除清单失败');
  const dirs = plan.dirs || [];
  const mb = plan.bytes ? (plan.bytes / 1048576).toFixed(1) + ' MB' : '';
  const tip = [
    `删除账号「${plan.nickname ? plan.nickname + '（' + a + '）' : a}」？`,
    '',
    `· 作品 ${plan.videos} 条、文件 ${plan.files} 个${mb ? '（' + mb + '）' : ''}`,
    dirs.length ? '· 文件夹 ' + dirs.length + ' 个：\n  ' + dirs.join('\n  ')
      : '· 没有单独的账号文件夹',
    (plan.linked || []).length ? '· 同人异号关联一起断掉' : '',
    '',
    '文件会移到 Windows 回收站（可还原），资料 / 关注 / 喜欢 / 收藏 / 播放历史一并删除。',
  ].filter((x) => x !== '').join('\n');
  // 自绘弹窗（不用 window.confirm：被浏览器「阻止更多对话框」后会静默返回 false）
  if (!(await askConfirm({ title: '删除账号', text: tip, ok: '删除', danger: true }))) return;
  const btn = $('#ahDel');
  const setBtnTxt = (t) => {
    if (!btn) return;
    btn.disabled = t !== '删除';
    const s = btn.querySelector('span');
    if (s) s.textContent = t;
  };
  setBtnTxt('删除中…');
  try {
    const d = await post('/api/author/delete', { author: a, confirm: true });
    if (!d || !d.ok) throw new Error((d && d.error) || '删除失败');
    const rows = d.rows || {};
    toast(d.failed && d.failed.length
      ? `已删除：作品 ${rows.videos || 0} 条、${d.moved} 项进回收站，${d.failed.length} 项失败（见控制台）`
      : `已删除「${a}」：作品 ${rows.videos || 0} 条，${d.moved} 项进了回收站`);
    if (d.failed && d.failed.length) console.warn('[del author] 失败:', d.failed);
    // 别停在一个已经不存在的作者页上
    S.author = '';
    S.authorInfo = null;
    if (location.hash === '#/authors') showAuthors(true);
    else location.hash = '#/authors';
  } catch (e) {
    toast(String(e.message || e), 5000);     // 删除失败原因要停久一点，别一闪而过
    setBtnTxt('删除');
  }
}

function bindHero() {
  const en = $('#ahEnrich');
  if (en) en.onclick = async () => {
    const it = heroBase();
    // 没有 sec_uid 才需要搜人挑；有的话直接重抓，别每次都让用户重选一遍
    if (!it.sec_uid) return openModal(S.author);
    const label = en.querySelector('span');
    const old = label ? label.textContent : '';
    en.disabled = true;
    if (label) label.textContent = '抓取中…';
    const d = await post('/api/dy/refill', { author: S.author, ...fillOpt() }).catch(() => ({}));
    if (label) label.textContent = old;
    en.disabled = false;
    if (!d.ok) return toast(d.error || '抓取失败');
    S.authorInfo = null;
    await loadAuthorInfo();
    await loadList(true);
    loadLinks(true);
    renderGrid();
    const how = d.how || '';
    const why = how === 'id_search' ? '（按抖音号抓到了对应的人）'
      : how === 'profile~' ? '（抖音号在接口里没有对应字段，沿用原资料）'
      : how === 'sug' ? '（抖音号联想直接命中）'
      : how === 'profile' ? '（按抖音号核对过，是本人）' : '';
    toast('资料已更新' + why + (d.profile && d.profile.bg ? '，含主页背景图' : ''));
  };
  const mn = $('#ahManual');
  if (mn) mn.onclick = () => openEdit(S.author);
  const sm = $('#ahSame');
  if (sm) sm.onclick = () => sameOpen(S.author);
  const mv = $('#ahMove');
  if (mv) mv.onclick = () => startPick();
  // 整号删除：作品文件进回收站 + 这个人的所有库记录（永远二次确认）
  const ad = $('#ahDel');
  if (ad) ad.onclick = () => deleteAuthor(S.author);
  const fw = $('#ahFollow');
  if (fw) fw.onclick = (e) => { e.stopPropagation(); toggleFollow(S.author); };
  const wb = $('#ahWatch');
  if (wb) wb.onclick = (e) => { e.stopPropagation(); addWatch(S.author); };
  const od = $('#ahOpenDy');
  if (od) od.onclick = () => {
    const it = heroBase();
    if (it.sec_uid) window.open('https://www.douyin.com/user/' + it.sec_uid, '_blank');
    else window.open('https://www.douyin.com/search/' + encodeURIComponent(S.author), '_blank');
  };
  const pb = $('#ahPin');
  if (pb) pb.onclick = () => toggleAuthorPin();
  const more = $('#ahMore');
  if (more) {
    more.onclick = () => {
      const box = more.closest('.ah-desc');
      const txt = box && box.querySelector('.ah-sig-txt');
      if (!txt) return;
      // 展开的是「正在查看的那条签名」全文（可能是历史签名），不能拿当前签名覆盖
      const { cur, hist } = sigHistList();
      const h = S.sigHistView && hist.find((x) => x.sig === S.sigHistView);
      txt.textContent = (h ? h.sig : cur) || '（当前没有签名）';
      more.remove();
    };
  }
  const sh = $('#ahSigHist');
  if (sh) {
    sh.onclick = (e) => {
      e.stopPropagation();
      const pop = sigHistPopEl();
      if (pop && !pop.hidden) { closeSigHist(); return; }
      openSigHist();
    };
  }
  const sb = $('#ahSigBack');
  if (sb) {
    sb.onclick = (e) => {
      e.stopPropagation();
      S.sigHistView = '';
      closeSigHist();
      renderGrid();
    };
  }
  // 作品过滤：已点赞 / 已收藏 / 收藏夹（收藏夹选项没到就先补一次再重画）
  const mk = $('#ahMark');
  if (mk) mk.onchange = () => {
    S.authorMark = mk.value;
    S.authorColl = '';
    loadList(true).then(renderGrid);
  };
  const cl = $('#ahColl');
  if (cl) cl.onchange = () => { S.authorColl = cl.value; loadList(true).then(renderGrid); };
  bindAuthorFilter();
  if (S.authorMark === 'fav' && !S.collections.length) {
    loadCollections().then(() => {
      if (S.mode === 'author' && S.authorMark === 'fav') renderGrid();
    });
  }
  // 标签直接切列表，不弹窗
  $$('[data-atab]', el.gridHead).forEach((b) => {
    b.onclick = () => {
      const t = b.dataset.atab;
      if (S.authorTab === t) return;
      S.authorTab = t;
      renderGrid();
      syncHash('replace');
      // 已经拉过这个号就先用缓存，切回来不再打扰抖音接口
      if (t === 'dy' && (!S.dyw || S.dyw.author !== S.author)) loadDyWorks(true);
      if (t === 'img') loadPureImgs(false);
      else pvClose();       // 离开纯图页签，别把大图浮层留在屏幕上
    };
  });
}

/* ══════════════════════════════════════════════════════════
   批量移档（作者主页多选 → 移到归档目录下别的用户 / 自己）
   ══════════════════════════════════════════════════════════
   只选本地作品（抖音线上作品没有文件）。文件保持原名搬到
   `归档根目录\目的用户\`，目标目录没有就新建；后端同时把库里这一行的
   归属改过去并打 manual=1 —— 否则下次扫描会按文件名首段把它归回原号。
   目标填自己（或留空）= 归档到自己名下，走的是同一条路。 */
/* 当前多选是不是在「纯图」页签（S.pick 里存的是图片绝对路径）。
   作品页签是 false（S.pick 里是作品 id）。 */
function pickPure() {
  return !!S.pick && S.mode === 'author' && S.authorTab === 'img';
}

function startPick() {
  if (S.mode !== 'author') return;
  const tab = S.authorTab || 'local';
  if (tab !== 'local' && tab !== 'img') return toast('先切到「作品」或「纯图」页签再批量移档');
  S.pick = new Set();
  S.pickAuthor = S.author || '';   // 记上是在哪个作者名下勾的，切号就作废
  S.pickTab = tab;
  renderGrid();
  syncPickBar();
  toast(tab === 'img' ? '点图勾选，或按住拖动框选，选好后点底部「移到…」'
                      : '点作品勾选，或在卡片间隙按住拖动框选，选好后点底部「移到…」');
}

function exitPick() {
  if (!S.pick) return;
  S.pick = null;
  S.pickAuthor = '';
  S.pickTab = '';
  mvSendClose();          // 「投给…」面板跟着多选一起收
  syncPickBar();
  renderGrid();
}

function togglePick(id) {
  if (!S.pick || !id) return;
  id = String(id);
  if (S.pick.has(id)) S.pick.delete(id);
  else S.pick.add(id);
  if (pickPure()) {
    el.grid.querySelectorAll('.pure-item').forEach((c) => {
      if ((c.dataset.pp || '') === id) c.classList.toggle('picked', S.pick.has(id));
    });
  } else {
    el.grid.querySelectorAll('.card').forEach((c) => {
      if (c.dataset.id === id) c.classList.toggle('picked', S.pick.has(id));
    });
  }
  syncPickBar();
}

function syncPickBar() {
  if (!el.pickBar) return;
  const on = !!S.pick;
  const pure = pickPure();
  el.pickBar.classList.toggle('pure-pick', pure);
  el.pickBar.hidden = !on;
  if (!on) return;
  const n = S.pick.size;
  const total = pure ? pvItems().length : S.list.length;
  if (el.pkUnit) el.pkUnit.textContent = pure ? '张' : '条';
  if (el.pkN) el.pkN.textContent = String(n);
  if (el.pkMove) el.pkMove.disabled = !n;
  if (el.pkSend) el.pkSend.disabled = !n;
  // 「关联…」是作者级动作，跟勾了哪几条无关 —— 一条没勾也能点（浮条出来就够）
  if (el.pkLink) el.pkLink.disabled = false;
  if (el.pkDel) el.pkDel.disabled = !n;
  // 批量置顶/置尾：既要勾了东西，也要当前列表真的可排序（按时间/点赞时没有顺序可言）
  const canPin = !pure && !!sortableCfg();
  if (el.pkTop) el.pkTop.disabled = !n || !canPin;
  if (el.pkBot) el.pkBot.disabled = !n || !canPin;
  if (el.pkDrag) el.pkDrag.classList.toggle('busy', !n);   // 没勾选时靠「拖某一条卡片」，把手本身不拖
  if (el.pkSelAll) {
    el.pkSelAll.textContent = n >= Math.max(1, total) ? '取消全选' : '全选本页';
  }
}

/* 本页（当前已加载列表）所有可选 key：作品页签 = 作品 id，纯图页签 = 绝对路径 */
function pickAllKeys() {
  const pure = pickPure();
  return pure
    ? pvItems().map((x) => String(x.p || '')).filter(Boolean)
    : S.list.filter((x) => x && !x._ext).map((x) => String(x.id)).filter(Boolean);
}
/* 把本页可选 key 全部并进 S.pick，并把卡片勾选圈同步上（一键归档用） */
function pickSelectAll() {
  if (!S.pick) return;
  pickAllKeys().forEach((k) => S.pick.add(k));
  if (pickPure()) {
    el.grid.querySelectorAll('.pure-item').forEach((c) => {
      c.classList.toggle('picked', S.pick.has(c.dataset.pp || ''));
    });
  } else {
    el.grid.querySelectorAll('.card').forEach((c) => {
      c.classList.toggle('picked', S.pick.has(c.dataset.id));
    });
  }
  syncPickBar();
}

function pickAllOrNone() {
  if (!S.pick) return;
  const pure = pickPure();
  const keys = pickAllKeys();
  const total = pure ? keys.length : S.list.length;
  if (S.pick.size >= Math.max(1, total)) {
    S.pick.clear();
    if (pure) {
      el.grid.querySelectorAll('.pure-item').forEach((c) => {
        c.classList.toggle('picked', S.pick.has(c.dataset.pp || ''));
      });
    } else {
      el.grid.querySelectorAll('.card').forEach((c) => {
        c.classList.toggle('picked', S.pick.has(c.dataset.id));
      });
    }
    syncPickBar();
  } else {
    pickSelectAll();
  }
}

/* ── 批量移档多选：框选（拖一个矩形，跟选框相交的作品 / 纯图一起选上） ──
   只在多选态生效：
   · 作品页签：卡片本身拖拽是「拖到别的标签页移档」（2026-12-04 的约定，不能抢），
     所以框选从卡片间隙 / 网格空白处按住拖动；点卡片（没拖）照旧勾选单张。
   · 纯图页签：图片本来就是 draggable=false，整个网格（含图片上）都能直接拖出选框。
   框选是**追加**（原先已勾的保留）；松手后那一下 click 吞掉，既不再勾一下也不会弹大图。
   拖到列表上下边缘会自动滚动，长列表也能一路框下去。 */
const pickBox = { armed: false, moved: false, pid: null, sx: 0, sy: 0, ex: 0, ey: 0,
                  el: null, raf: 0, suppress: false };

function pickBoxEl() {
  if (!pickBox.el) {
    const d = document.createElement('div');
    d.className = 'pick-box';
    d.hidden = true;
    document.body.appendChild(d);
    pickBox.el = d;
  }
  return pickBox.el;
}

function pickBoxPaint() {
  const b = pickBoxEl();
  b.style.left = Math.min(pickBox.sx, pickBox.ex) + 'px';
  b.style.top = Math.min(pickBox.sy, pickBox.ey) + 'px';
  b.style.width = Math.abs(pickBox.ex - pickBox.sx) + 'px';
  b.style.height = Math.abs(pickBox.ey - pickBox.sy) + 'px';
  b.hidden = false;
}

function pickBoxAutoScroll() {
  if (!pickBox.moved) return;
  const host = el.viewGrid;
  if (host) {
    const r = host.getBoundingClientRect();
    // 钉住头部时，吸顶头部占住的区域不算「可见列表区」：上边界从头部下沿算
    const hd = (S.mode === 'author' && S.authorPin) ? document.getElementById('gridHead') : null;
    const top0 = hd ? Math.max(r.top, hd.getBoundingClientRect().bottom) : r.top;
    if (pickBox.ey < top0 + 36) host.scrollTop -= 14;
    else if (pickBox.ey > r.bottom - 36) host.scrollTop += 14;
  }
  pickBox.raf = requestAnimationFrame(pickBoxAutoScroll);
}

function pickBoxStop() {
  if (pickBox.raf) { cancelAnimationFrame(pickBox.raf); pickBox.raf = 0; }
  if (pickBox.el) pickBox.el.hidden = true;
  pickBox.armed = false;
  pickBox.moved = false;
  pickBox.pid = null;
}

function pickBoxHits() {
  const l = Math.min(pickBox.sx, pickBox.ex), r = Math.max(pickBox.sx, pickBox.ex);
  let t = Math.min(pickBox.sy, pickBox.ey), b = Math.max(pickBox.sy, pickBox.ey);
  // 钉住头部时，被吸顶头部盖住的卡片不算框到（看不见的不选）
  if (S.mode === 'author' && S.authorPin && el.gridHead) {
    const hb = el.gridHead.getBoundingClientRect().bottom;
    if (hb > 0) t = Math.max(t, hb);
  }
  const pure = pickPure();
  const nodes = el.grid.querySelectorAll(pure ? '.pure-item' : '.card');
  const keys = [];
  nodes.forEach((n) => {
    const q = n.getBoundingClientRect();
    if (q.right < l || q.left > r || q.bottom < t || q.top > b) return;
    const k = pure ? (n.dataset.pp || '') : (n.dataset.id || '');
    if (k) keys.push(k);
  });
  return keys;
}

function pickBoxApply(keys) {
  if (!S.pick || !keys.length) return 0;
  const before = S.pick.size;
  keys.forEach((k) => S.pick.add(k));
  if (pickPure()) {
    el.grid.querySelectorAll('.pure-item').forEach((c) => {
      c.classList.toggle('picked', S.pick.has(c.dataset.pp || ''));
    });
  } else {
    el.grid.querySelectorAll('.card').forEach((c) => {
      c.classList.toggle('picked', S.pick.has(c.dataset.id || ''));
    });
  }
  syncPickBar();
  return S.pick.size - before;
}

el.viewGrid.addEventListener('pointerdown', (e) => {
  if (!S.pick || e.button !== 0 || e.pointerType === 'touch') return;
  if (!(S.mode === 'author' && (S.authorTab === 'local' || S.authorTab === 'img'))) return;
  if (!(e.target === el.grid || (e.target.closest && e.target.closest('#grid')))) return;
  const pure = pickPure();
  // 作品页签：卡片本身是「拖到别的标签页」的原生拖拽，不从卡片上起框（从间隙/空白处起）
  if (!pure && e.target.closest && e.target.closest('.card')) return;
  // 纯图页签：点在图片上就起框；必须挡掉原生「拖图片」——不挡的话浏览器一起拖就 pointercancel，
  // pointermove 断流、框根本画不出来（松手也不会有 pointerup）
  if (pure && e.target.closest && e.target.closest('.pure-item')) e.preventDefault();
  pickBox.suppress = false;
  pickBox.armed = true;
  pickBox.moved = false;
  pickBox.pid = e.pointerId;
  pickBox.sx = pickBox.ex = e.clientX;
  pickBox.sy = pickBox.ey = e.clientY;
});

window.addEventListener('pointermove', (e) => {
  if (!pickBox.armed || e.pointerId !== pickBox.pid) return;
  if (!S.pick) { pickBoxStop(); return; }
  pickBox.ex = e.clientX;
  pickBox.ey = e.clientY;
  if (!pickBox.moved) {
    if (Math.abs(pickBox.ex - pickBox.sx) < 4 && Math.abs(pickBox.ey - pickBox.sy) < 4) return;
    pickBox.moved = true;
    pickBoxPaint();
    pickBox.raf = requestAnimationFrame(pickBoxAutoScroll);
    return;
  }
  pickBoxPaint();
});

function pickBoxFinish(e) {
  if (!pickBox.armed || e.pointerId !== pickBox.pid) return;
  const wasMoved = pickBox.moved;
  if (wasMoved) { pickBox.ex = e.clientX; pickBox.ey = e.clientY; }
  const keys = wasMoved ? pickBoxHits() : [];
  pickBoxStop();
  if (!wasMoved || !S.pick) return;
  // 松手后浏览器会补发一个 click：吞掉它，别再切换勾选或弹出纯图大图（80ms 兜底）
  pickBox.suppress = true;
  setTimeout(() => { pickBox.suppress = false; }, 80);
  const added = pickBoxApply(keys);
  const unit = pickPure() ? '张' : '条';
  if (!keys.length) toast('框选没框到东西', 1600);
  else toast(added > 0 ? `框选加入 ${added} ${unit}（已选 ${S.pick.size}）`
                       : `框到的 ${keys.length} ${unit}本来就已经选中了`, 2000);
}
window.addEventListener('pointerup', pickBoxFinish);
window.addEventListener('pointercancel', () => { if (pickBox.armed) pickBoxStop(); });
window.addEventListener('blur', () => { if (pickBox.armed) pickBoxStop(); });

/* 框选松手后的那一下 click（落在卡片 / 纯图上）直接吞掉，不触发勾选或打开 */
window.addEventListener('click', (e) => {
  if (!pickBox.suppress) return;
  pickBox.suppress = false;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

/* 「批量删除」：口径跟播放页单条删除完全一致 —— 本地文件（图文连整套素材和音乐）
   进回收站，库记录一并清掉；后端 /api/del/batch 是逐条复用 del_video_record。 */
async function pkDelete() {
  if (!S.pick || !S.pick.size) return toast('先勾选要删除的作品');
  if (pickPure()) return toast('纯图没有入库记录，暂不支持批量删除');
  const ids = [...S.pick];
  const n = ids.length;
  const ok = await askConfirm({
    title: '删除选中的作品',
    text: `共 ${n} 条作品：本地文件（图文连整套素材和音乐）移到回收站，数据库记录一并删除。\n`
      + `文件在回收站里可以还原。`,
    ok: `删除 ${n} 条`,
  });
  if (!ok) return;
  if (el.pkDel) { el.pkDel.disabled = true; el.pkDel.textContent = '删除中…'; }
  const d = await post('/api/del/batch', { ids })
    .catch((e) => ({ ok: false, error: String(e && e.message || e) }));
  if (el.pkDel) { el.pkDel.disabled = false; el.pkDel.textContent = '删除'; }
  if (!d || !d.ok) return toast((d && d.error) || '删除失败');
  const errs = d.errors || [];
  toast(`已删除 ${d.deleted} 条，文件在回收站`
    + (errs.length ? `；${errs.length} 项没删掉：${errs[0]}` : ''), 6000);
  // 删掉的先从当前列表摘掉，别留点不开的死卡片；分页 offset 交给 loadList(true) 重置
  const dead = new Set(ids.map(String));
  S.list = S.list.filter((x) => !dead.has(String(x.id)));
  exitPick();
  await loadList(true);
  renderGrid();
  loadStats();                              // 左侧「作品 N」跟着变
}

function mvOpen() {
  if (!S.pick || !S.pick.size) return toast(pickPure() ? '先勾选要移动的图片' : '先勾选要移动的作品');
  if (!el.moveModal) return;
  const me = S.author || '';
  const pure = pickPure();
  el.mvHint.textContent = pure
    ? `把选中的 ${S.pick.size} 张纯图移到归档目录下指定用户的文件夹，文件名不改；`
      + `目标文件夹没有会自动新建。留空 = 移到自己${me ? '（' + me + '）' : ''}。`
    : `把选中的 ${S.pick.size} 条作品移到归档目录下指定用户的文件夹，文件名不改；`
      + `目标文件夹没有会自动新建。留空 = 移到自己${me ? '（' + me + '）' : ''}。`;
  if (el.mvFrom) el.mvFrom.textContent = me ? `当前作者：${me}` : '';
  el.mvTo.value = '';
  el.mvSug.innerHTML = '';
  el.moveModal.hidden = false;
  setTimeout(() => { try { el.mvTo.focus(); } catch (e) {} }, 30);
}

function mvClose() {
  if (el.moveModal) el.moveModal.hidden = true;
}

let mvTimer = 0;
async function mvSuggest() {
  if (!el.mvSug) return;
  const q = (el.mvTo.value || '').trim();
  if (!q) { el.mvSug.innerHTML = ''; return; }
  const d = await api('/api/authors?q=' + encodeURIComponent(q) + '&limit=8')
    .catch(() => null);
  const list = (d && d.items) || [];
  el.mvSug.innerHTML = list.slice(0, 8).map((a) => `
    <button class="mv-sg" data-mva="${esc(a.author)}" type="button">
      <b>${esc(a.nickname || a.author)}</b>
      <i>${esc(a.dy_id || a.author)}</i>
      <span>${a.n ? a.n + ' 个作品' : '库里没有作品'}</span>
    </button>`).join('');
}

/* 批量移档遇到同名冲突：后端的 conflicts → 问用户要不要把冲突的这几条加短唯一后缀
   （_dup_六位id，加在扩展名前）重命名后移入。确认后只把冲突这几条带 rename:1 再发一次，
   把结果并回第一次响应 d（已搬成功的那些不受影响）。
   纯图走 /api/move/pure（body.paths），作品走 /api/move（body.ids）。
   用户点取消 / 第二次也还冲突 → 保持不动，结果里如实报没动几条。 */
async function mvRetryRename(d, to, pure) {
  const cs = (d && d.conflicts) || [];
  if (!cs.length) return d;
  const ex = cs[0].suggest ? `\n比如：${cs[0].suggest}` : '';
  const yes = await askConfirm({
    title: `有 ${cs.length} 条同名冲突`,
    text: `${cs[0].why || '目标目录已有同名文件'}。\n`
      + `这几条先没动（不会覆盖已有文件）。要加短唯一后缀重命名后移入吗？${ex}\n`
      + `不重命名的话这几条保持原样不动。`,
    ok: '重命名移入',
  });
  if (!yes) return d;
  const keys = cs.map((c) => c.id).filter((x) => x !== undefined && x !== null && x !== '');
  if (!keys.length) return d;
  const r2 = await post(pure ? '/api/move/pure' : '/api/move',
    pure ? { paths: keys, to, rename: 1 } : { ids: keys, to, rename: 1 })
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  if (!r2 || !r2.ok) {
    d.errors = (d.errors || []).concat([(r2 && r2.error) || '重命名移入失败']);
    return d;
  }
  d.moved = (d.moved || 0) + (r2.moved || 0);
  d.alt_cleared = (d.alt_cleared || 0) + (r2.alt_cleared || 0);
  d.to = r2.to || d.to;
  const names = cs.map((c) => c.name).filter(Boolean);
  d.errors = (d.errors || [])
    .filter((m) => !names.some((nm) => String(m).startsWith(nm + '：')))
    .concat(r2.errors || []);
  d.conflicts = r2.conflicts || [];
  return d;
}

async function mvSubmit(opts) {
  if (!S.pick || !S.pick.size) return;
  const pure = pickPure();
  const ids = [...S.pick];
  // opts.self = 一键归档：不等弹窗输入，目标固定是自己（等同「移到…」留空直接点开始移动）
  // opts.skipConfirm = 选中的全在 localStorage dylib_quick_root 指定的根 → 不再弹确认，直接移动
  const forceSelf = !!(opts && opts.self);
  const skipConfirm = forceSelf && !!(opts && opts.skipConfirm);
  const typed = forceSelf ? '' : (el.mvTo.value || '').trim();
  const target = typed || S.author;
  const self = !typed || nk(typed) === nk(S.author);
  if (!target) return toast('目的用户不能为空');
  const ok = skipConfirm ? true : await askConfirm({
    title: self ? '归档到自己名下' : (pure ? '把纯图移给别人' : '把作品移给别人'),
    text: pure
      ? `共 ${ids.length} 张纯图，文件将移动到「${target}」的文件夹（${self ? '自己' : '对方'}）。`
        + `文件名不改；目标文件夹没有会自动新建。`
      : `共 ${ids.length} 条作品，文件将移动到「${target}」的文件夹（${self ? '自己' : '对方'}）。`
        + `文件名不改；目标文件夹没有会自动新建。`
        + (self ? '' : `\n归属会彻底转到对方名下：清掉按文件名算出来的共有/关联号标记，原号不再看到这些作品。`),
    ok: '开始移动',
  });
  if (!ok) return;
  if (el.mvOk) { el.mvOk.disabled = true; el.mvOk.textContent = '移动中…'; }
  const d = await post(pure ? '/api/move/pure' : '/api/move',
    pure ? { paths: ids, to: target } : { ids, to: target })
    .catch((e) => ({ ok: false, error: String(e && e.message || e) }));
  if (el.mvOk) { el.mvOk.disabled = false; el.mvOk.textContent = '移动'; }
  if (!d || !d.ok) return toast((d && d.error) || '移动失败');
  mvClose();
  const r = await mvRetryRename(d, target, pure);     // 同名冲突 → 问是否重命名移入
  resetAuthorRootAfterMove();   // 移档后回到「全部根目录」+ 清根目录分布缓存
  const errs = r.errors || [];
  toast(`已移动 ${r.moved} ${pure ? '张' : '条'}到「${r.to || target}」`
    + (errs.length ? `，${errs.length} ${pure ? '张' : '条'}没动：${errs[0]}` : ''), 6000);
  exitPick();
  if (pure) {
    await loadPureImgs(true);      // 重新拉纯图列表（内部会 renderGrid）
  } else {
    await loadList(true);
    renderGrid();
  }
}

/* 移档成功后：当前若正按根目录筛选，回到「全部根目录」再刷新 ——
   刚移走的可能正好是那个根下的全部作品，不然下拉还停在一个已经没有内容的根上、
   列表一片空。顺带作废根目录分布缓存（计数 / 新归档根都变了），下次重拉。 */
function resetAuthorRootAfterMove() {
  rootsUsedCache = null;   // 移档可能改变根目录分布（计数/新归档根）→ 下次进作者页重拉
  if (S.mode === 'author' && S.authorRoot) S.authorRoot = '';
}

/* ── 判「选中的文件是不是都在可快速归档的根」：纯图按路径前缀对 /api/roots 的 path 匹配 ── */
let rootsPathCache = null;
async function rootPathsCached() {
  if (rootsPathCache) return rootsPathCache;
  const d = await api('/api/roots').catch(() => null);
  rootsPathCache = (d && d.roots) || [];
  return rootsPathCache;
}
function rootNameOfPath(p, roots) {
  const norm = (s) => String(s || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const pth = norm(p);
  for (const r of (roots || [])) {
    const rp = norm(r && r.path);
    if (rp && (pth === rp || pth.startsWith(rp + '\\'))) return r.name || '';
  }
  return '';
}
function pickedAllInRoot(rootName, roots) {
  if (!S.pick || !S.pick.size) return false;
  for (const k of S.pick) {
    let nm = '';
    if (pickPure()) {
      nm = rootNameOfPath(k, roots);
    } else {
      const it = (S.list || []).find((x) => x && String(x.id) === String(k));
      if (!it) return false;
      nm = it.root || rootNameOfPath(it.path, roots);
    }
    if (nm !== rootName) return false;
  }
  return true;
}

/* 「一键归档」：自动全选本页，然后直接按「归档到自己名下」走批量移档
   （等同 全选本页 → 移到… → 目的留空=自己 → 开始移动，只省掉手选和填弹窗）。
   选中文件都在配置的快速归档根时不再弹确认，直接移动（默认关闭）。
   同名冲突仍走 mvRetryRename 的重命名确认；成功后 exitPick + 刷新列表。 */
async function pkOneKeyArchive() {
  if (!S.pick || S.pkArchBusy) return;
  const pure = pickPure();
  if (!S.author) return toast('先打开某个作者主页');
  if (!pickAllKeys().length) return toast(pure ? '本页没有可归档的图片' : '本页没有可归档的作品');
  pickSelectAll();
  // 判根：作品看 S.list[].root（缺字段/纯图时按路径前缀对 roots 配置匹配）
  const picked = [...S.pick];
  const needPath = pure || picked.some((k) => {
    const it = (S.list || []).find((x) => x && String(x.id) === String(k));
    return !it || !it.root;
  });
  const roots = needPath ? await rootPathsCached() : [];
  // 可选免确认快速归档根：默认不启用，避免陌生环境下的误移。
  // 需要时在控制台执行 localStorage.setItem('dylib_quick_root', '<配置里的根名称>')
  let quickRoot = '';
  try { quickRoot = (localStorage.getItem('dylib_quick_root') || '').trim(); } catch (e) {}
  const allQuick = quickRoot ? pickedAllInRoot(quickRoot, roots) : false;
  S.pkArchBusy = true;
  if (el.pkArch) { el.pkArch.disabled = true; el.pkArch.textContent = '归档中…'; }
  try {
    await mvSubmit({ self: true, skipConfirm: allQuick });
  } finally {
    S.pkArchBusy = false;
    if (el.pkArch) { el.pkArch.disabled = false; el.pkArch.textContent = '一键归档'; }
    syncPickBar();
  }
}

if (el.pickBar) {
  el.pickBar.hidden = true;
  if (el.pkSelAll) el.pkSelAll.onclick = () => pickAllOrNone();
  if (el.pkArch) el.pkArch.onclick = () => pkOneKeyArchive();
  if (el.pkSelNone) el.pkSelNone.onclick = () => { if (S.pick) { S.pick.clear(); exitPickKeepBar(); } };
  el.pkMove.onclick = () => mvOpen();
  if (el.pkSend) el.pkSend.onclick = () => mvSendOpen('move');
  if (el.pkLink) el.pkLink.onclick = () => mvSendOpen('link');
  if (el.pkDel) el.pkDel.onclick = () => pkDelete();
  el.pkCancel.onclick = () => exitPick();
}

/* ══════════════════════════════════════════════════════════
   跨标签页移档：拖过去 / 或点「投给…」投过去
   ══════════════════════════════════════════════════════════
   两个标签页各开一个主页，把 A 页的作品（勾选的那批，或直接拖某一条）拖到
   B 页的标签页上松开，直接搬进 B 的作者目录；不想拖就用浮条的「投给…」，
   它一次性 ping 出这台机器上另外开着的作者主页，点一个即可。
   后端 /api/move 本来就支持跨作者，这里只解决「数据怎么从 A 页带到 B 页」：

     · dataTransfer 只放一个 token —— 自定义 MIME 跨标签页会被清空，text/plain 不会；
     · 真正的 ids 放在同源共享存储里（两个标签页天然共享，不轮询、不留定时器）。

   拖到标签页这一段由浏览器接管（悬停 0.7~1 秒自动切过去），期间源页收不到任何
   事件，所以 dragstart 就得把引导条亮出来，否则那 1 秒的「什么都没发生」会被当成坏了。
   只支持同一个浏览器里的标签页/窗口：换浏览器共享存储不通，对面不会响应。 */
const MV_KEY = 'dylib_mv_drag';     // {tk, ids, from, t}
const MV_DONE = 'dylib_mv_done';    // 目标页搬完写一条，源页收到就自己刷新
const MV_LIVE = 120000;             // 2 分钟内的才认：够一次拖拽，也不让旧 token 被误落

function mvPayload() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(MV_KEY) || 'null'); } catch (e) { d = null; }
  if (!d || !d.ids || !d.ids.length || !d.t) return null;
  return (Date.now() - d.t > MV_LIVE) ? null : d;
}
function mvConsume() { try { localStorage.removeItem(MV_KEY); } catch (e) {} }
/* 落地页认得的目标：必须正停在某个作者的作品页，S.author 就是归档 key */
function mvTarget() { return (S.mode === 'author' && S.author) ? S.author : ''; }

function mvTip(d) {
  let t = document.getElementById('mvDragTip');
  if (!t) {
    t = document.createElement('div');
    t.id = 'mvDragTip';
    document.body.appendChild(t);
  }
  t.innerHTML = '把鼠标移到 <b>目标主页的标签页</b> 上停 1 秒，切过去后再移进页面松手'
    + '<em>本页带着 ' + d.ids.length + ' 条' + (d.from ? '（' + esc(d.from) + '）' : '') + '</em>';
  t.classList.add('on');
}
function mvTipOff() {
  const t = document.getElementById('mvDragTip');
  if (t) t.classList.remove('on');
}

/* 拖拽影像：默认会是那颗把手本身，太小看不出"拖了几条" */
function mvGhost(e, d) {
  try {
    const g = document.createElement('div');
    g.textContent = '移 ' + d.ids.length + ' 条 →';
    g.style.cssText = 'position:fixed;left:-9999px;top:-9999px;padding:7px 13px;border-radius:9px;'
      + 'background:#fe2c55;color:#fff;font:600 13px/1.3 system-ui,"Microsoft YaHei",sans-serif;'
      + 'white-space:nowrap;box-shadow:0 8px 20px rgba(0,0,0,.45)';
    document.body.appendChild(g);
    e.dataTransfer.setDragImage(g, 22, 18);
    setTimeout(() => g.remove(), 0);
  } catch (err) {}
}

/* ---------- 源页：从浮条把手 / 或直接拖一张卡片 出去 ---------- */
let mvSrcDragging = false;
/* 起拖都走这里：把手＝拖已勾选的那批；卡片＝勾了就是整批，没勾就只这一条 */
function mvKick(e, ids) {
  const d = {
    tk: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    ids: ids.slice(),
    from: S.author || '',
    t: Date.now(),
  };
  try { localStorage.setItem(MV_KEY, JSON.stringify(d)); } catch (err) {}
  mvSrcDragging = true;
  try {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'dylib-move:' + d.tk);
  } catch (err) {}
  mvGhost(e, d);
  mvTip(d);
  return d;
}
function mvDragEnd() {
  mvSrcDragging = false;
  // 这里**不删** token：目标页的 drop 可能比本页 dragend 还晚一点点。
  // 让目标页用完自己删；没落成的话 2 分钟后自然失效。
  mvTipOff();
  if (el.grid) el.grid.querySelectorAll('.card.mvdrag').forEach((c) => c.classList.remove('mvdrag'));
}

if (el.pkDrag) {
  el.pkDrag.addEventListener('dragstart', (e) => {
    if (!S.pick || !S.pick.size) { e.preventDefault(); return; }
    mvKick(e, [...S.pick]);
  });
  el.pkDrag.addEventListener('dragend', mvDragEnd);
}

/* 直接拖卡片：多选态下卡片才是可拖的（平时那是排序/进收藏夹的手势）。
   没勾选也能拖 —— 拖哪条就移哪条，省掉「先勾一下」这一步。 */
if (el.grid) {
  el.grid.addEventListener('dragstart', (e) => {
    if (!S.pick) return;                          // 不在多选态：交给排序那条
    const c = e.target.closest ? e.target.closest('.card') : null;
    if (!c || !c.dataset.id) return;
    const id = String(c.dataset.id);
    const ids = (S.pick.size && S.pick.has(id)) ? [...S.pick] : [id];
    el.grid.querySelectorAll('.card.mvdrag').forEach((x) => x.classList.remove('mvdrag'));
    c.classList.add('mvdrag');
    mvKick(e, ids);
  });
  el.grid.addEventListener('dragend', () => { if (mvSrcDragging) mvDragEnd(); });
}

/* ---------- 目标页：整页当放置区 ---------- */
let mvZone = null;
let mvCap = null;                    // 本次拖入捕获到的载荷
function mvZoneEl() {
  if (mvZone) return mvZone;
  mvZone = document.createElement('div');
  mvZone.id = 'mvDropZone';
  mvZone.innerHTML = '<div class="mvd-in"><div class="mvd-t"></div><div class="mvd-s"></div></div>';
  document.body.appendChild(mvZone);
  return mvZone;
}
function mvZoneOff() {
  mvCap = null;
  if (mvZone) mvZone.classList.remove('on', 'bad');
}
function mvShowZone(p) {
  const z = mvZoneEl();
  const tgt = mvTarget();
  const self = tgt && p.from && nk(p.from) === nk(tgt);
  const bad = !tgt || !!self;
  z.classList.toggle('bad', bad);
  const t = z.querySelector('.mvd-t');
  const s = z.querySelector('.mvd-s');
  if (!tgt) {
    t.textContent = '这页不是作者主页';
    s.innerHTML = '切到<b>目标作者的作品页</b>再松手';
  } else if (self) {
    t.textContent = '就在当前这个作者下';
    s.innerHTML = '这 <b>' + p.ids.length + '</b> 条本来就在「' + esc(tgt) + '」名下，不用移';
  } else {
    t.textContent = '松手移到这里';
    s.innerHTML = '从「' + esc(p.from || '另一个主页') + '」移来 <b>' + p.ids.length + '</b> 条'
      + ' → 「' + esc(tgt) + '」';
  }
  z.classList.add('on');
}

window.addEventListener('dragenter', (e) => {
  if (mvSrcDragging) return;                   // 源页自己：不当地
  if (mvLocalDrag) return;                     // 页内排序/进收藏夹：更不是
  if (dtHasFiles(e)) return;                   // 文件拖入交给上传那条逻辑
  if (mvCap) return;                           // 已经在这次拖拽里了
  const p = mvPayload();
  if (!p) return;
  mvCap = p;
  mvShowZone(p);
});
window.addEventListener('dragover', (e) => {
  if (!mvCap) return;
  e.preventDefault();
  try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
});
window.addEventListener('dragleave', (e) => {
  // 只有真正离开窗口/拖拽被取消时坐标才会归零，子元素之间穿梭不算
  if (!mvCap) return;
  if (e.clientX <= 0 && e.clientY <= 0) mvZoneOff();
});
window.addEventListener('keydown', (e) => {
  if (mvCap && (e.key === 'Escape' || e.key === 'Esc')) mvZoneOff();
});
window.addEventListener('drop', (e) => {
  if (!mvCap) return;
  const p = mvCap;
  e.preventDefault();
  mvZoneOff();
  mvConsume();                                 // 用完立刻删，免得后面别的拖拽误落
  mvApply(p);
});

async function mvApply(p) {
  const tgt = mvTarget();
  if (!tgt) {
    toast('这页不是作者主页，切到目标作者的作品页再拖', 4000);
    return;
  }
  if (p.from && nk(p.from) === nk(tgt)) {
    toast('这 ' + p.ids.length + ' 条本来就在「' + tgt + '」名下，不用移', 3600);
    return;
  }
  const ids = p.ids.slice();
  const ok = await askConfirm({
    title: '移到「' + tgt + '」',
    text: '从「' + (p.from || '另一个主页') + '」拖来 ' + ids.length + ' 条作品。'
      + '文件会搬到「' + tgt + '」的目录，文件名不改；目标目录没在就新建。',
    ok: '开始移动',
  });
  if (!ok) return;
  toast('正在搬 ' + ids.length + ' 条，别关这个标签页', 4000);
  const d = await post('/api/move', { ids, to: tgt })
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  if (!d || !d.ok) { toast('没搬成：' + ((d && d.error) || '移动失败'), 6000); return; }
  const r = await mvRetryRename(d, tgt, false);       // 同名冲突 → 问是否重命名移入
  resetAuthorRootAfterMove();   // 移档后回到「全部根目录」+ 清根目录分布缓存
  const errs = r.errors || [];
  const moved = r.moved || ids.length;
  try {
    localStorage.setItem(MV_DONE, JSON.stringify({
      from: p.from || '', to: r.to || tgt, n: moved, t: Date.now(),
    }));
  } catch (e) {}
  toast('已移来 ' + moved + ' 条（来自「' + (p.from || '另一个主页') + '」）'
    + (errs.length ? '，' + errs.length + ' 条没动：' + errs[0] : ''), 7000);
  await loadList(true);
  renderGrid();
  loadStats();
}

/* ══════════════════════════════════════════════════════════
   「投给…」/「关联…」共用一套按需 ping：点一下列出「这台机器上另外开着的
   作者主页」，区别只在点中之后干什么 —— 投给 = 搬文件（/api/move），
   关联 = 只把两个号在库里挂成同人异号（/api/dy/author/link，不动文件）。
   全靠一次性 ping —— 不心跳、不轮询、不留后台定时器：
     源页写一条 dylib_mv_ask {nonce,t}
       → 别的标签页收到 storage 事件（写的那页自己收不到）→ 自己在作者页就回一条
         dylib_mv_here:<nonce>:<rand> {author,nick,t}
       → 源页在 450ms 内收齐、列出来；关掉面板时把这批 key 删掉。
   不点时两边都不写不读，唯一常驻的只是本来就有的那条 storage 监听。
   ══════════════════════════════════════════════════════════ */
const MV_ASK = 'dylib_mv_ask';
const MV_HERE = 'dylib_mv_here';
const MV_LINK = 'dylib_mv_link';        // 关联完成 → 对方标签页刷新同人异号下拉
const MV_ASK_MS = 450;
let mvPing = null;                      // {nonce, mode, list, keys, timer}

function mvSendPanel() {
  let p = document.getElementById('mvSendPanel');
  if (!p) {
    p = document.createElement('div');
    p.id = 'mvSendPanel';
    p.hidden = true;
    document.body.appendChild(p);
    p.addEventListener('click', (e) => {
      if (e.target.closest('[data-msx]')) { mvSendClose(); return; }
      if (e.target.closest('[data-msmore]')) { mvMoreToggle(); return; }
      const b = e.target.closest('[data-msa]');
      if (b && !b.disabled) (p.dataset.mode === 'link' ? mvLinkTo : mvSendTo)(b.dataset.msa);
    });
    // 「更多」区里的搜索框：输入即防抖搜索（只重画列表区，不动输入框焦点）
    p.addEventListener('input', (e) => {
      const t = e.target;
      if (!t || t.id !== 'msMoreQ' || !mvPing) return;
      mvPing.mq = t.value || '';
      clearTimeout(mvPing.mtimer);
      mvPing.mtimer = setTimeout(() => {
        if (!mvPing || !mvPing.more) return;
        mvMoreLoad((mvPing.mq || '').trim());
      }, 220);
    });
    p.addEventListener('keydown', (e) => {
      if (e.target && e.target.id === 'msMoreQ' && e.key === 'Enter') {
        e.preventDefault();
        if (!mvPing) return;
        clearTimeout(mvPing.mtimer);
        mvMoreLoad((mvPing.mq || '').trim());
      }
    });
  }
  return p;
}
function mvPlacePanel() {
  const p = document.getElementById('mvSendPanel');
  if (!p || p.hidden) return;
  const r = (el.pickBar && !el.pickBar.hidden) ? el.pickBar.getBoundingClientRect() : null;
  const bottom = (r && r.height) ? (innerHeight - r.top + 10) : 78;
  p.style.bottom = Math.max(12, Math.round(bottom)) + 'px';
}
window.addEventListener('resize', mvPlacePanel);

function mvSendClose() {
  if (mvPing) {
    clearTimeout(mvPing.timer);
    clearTimeout(mvPing.mtimer);
    mvPing.keys.forEach((k) => { try { localStorage.removeItem(k); } catch (e) {} });
    mvPing = null;
  }
  try { localStorage.removeItem(MV_ASK); } catch (e) {}
  const p = document.getElementById('mvSendPanel');
  if (p) p.hidden = true;
}

function mvSendOpen(mode) {
  mode = mode === 'link' ? 'link' : 'move';
  const ids = S.pick ? [...S.pick] : [];
  if (mode === 'move' && !ids.length) return toast('先勾选要移动的作品', 3000);
  mvSendClose();
  const p = mvSendPanel();
  const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // more/mq/mres…: 「更多」展开区（库里最近加入的作者 + 搜索作者）的状态；
  // mvSendRender 会整体重画面板，这些状态挂在 mvPing 上才不会丢
  mvPing = { nonce: nonce, mode: mode, list: [], keys: [], timer: 0, done: false, until: 0,
    more: false, mq: '', mres: null, mloadErr: '', mseq: 0, mtimer: 0 };
  p.dataset.mode = mode;
  p.hidden = false;
  p.innerHTML = '<div class="ms-h">' + (mode === 'link' ? '关联到哪个号' : '投给哪个主页')
    + '<button class="ms-x" data-msx type="button" title="关闭">×</button></div>'
    + '<div class="ms-l"><div class="ms-e">正在找这台机器上另外开着的作者主页…</div></div>';
  mvPlacePanel();
  try {
    localStorage.setItem(MV_ASK, JSON.stringify({ nonce: nonce, t: Date.now(),
      from: S.author || '', mode: mode }));
  } catch (e) {}
  mvPing.timer = setTimeout(mvSendRender, MV_ASK_MS);
}

/* 「更多」展开区：默认列几条库里最近加入的作者（/api/authors?sort=added），
   输入框按 抖音号 / 昵称 / 作者名 搜全部作者。点中任何一行都走上面的 data-msa 委托，
   投给 = mvSendTo（搬文件），关联 = mvLinkTo（只挂同人异号）。 */
const MV_MORE_N = 6;                    // 展开后默认显示几位最近加入的作者
let MV_MORE_SEQ = 0;
function mvMoreBoxHTML() {
  return '<div class="ms-mbox">'
    + '<input class="ms-q" id="msMoreQ" type="text" autocomplete="off" spellcheck="false"'
    + ' placeholder="搜索作者：抖音号 / 昵称 / 作者名" value="' + esc(mvPing.mq || '') + '" />'
    + '<div class="ms-sub" id="msMoreSub">最近加入的作者</div>'
    + '<div class="ms-l ms-ml" id="msMoreL"></div>'
    + '</div>';
}
function mvMoreLoad(q) {
  if (!mvPing) return;
  const seq = ++MV_MORE_SEQ;
  mvPing.mseq = seq;
  const qs = (q || '').trim();
  const pingN = (mvPing.list || []).length;
  // 默认列表把已经在上方列出的号过滤掉，所以多取几条补足 MV_MORE_N；搜索时不过滤
  const lim = qs ? 12 : Math.min(24, MV_MORE_N + pingN);
  const url = '/api/authors?limit=' + lim + '&sort=' + (qs ? 'n' : 'added')
    + (qs ? '&q=' + encodeURIComponent(qs) : '');
  mvPing.mres = null;
  mvPing.mloadErr = '';
  mvMorePaint();
  api(url).then((d) => {
    if (!mvPing || mvPing.mseq !== seq) return;
    mvPing.mres = (d && d.items) || [];
    mvMorePaint();
  }).catch((e) => {
    if (!mvPing || mvPing.mseq !== seq) return;
    mvPing.mres = [];
    mvPing.mloadErr = String((e && e.message) || e || '读取失败');
    mvMorePaint();
  });
}
function mvMorePaint() {
  if (!mvPing) return;
  const lEl = document.getElementById('msMoreL');
  if (!lEl) return;
  const lk = mvPing.mode === 'link';
  const me = nk(S.author || '');
  const q = (mvPing.mq || '').trim();
  const seen = Object.create(null);
  if (!q) {
    // 默认（最近加入）列表不重复显示上方「另外开着的作者主页」里已有的号
    for (const it of mvPing.list) {
      const a = it && it.author ? String(it.author) : '';
      if (a) seen[nk(a)] = 1;
    }
  }
  let sub = q ? ('搜索「' + q + '」· ' + ((mvPing.mres || []).length) + ' 个作者') : '最近加入的作者';
  if (mvPing.mloadErr) {
    lEl.innerHTML = '<div class="ms-e">读取作者失败：' + esc(mvPing.mloadErr) + '</div>';
  } else if (mvPing.mres === null) {
    lEl.innerHTML = '<div class="ms-e">正在读取作者…</div>';
  } else {
    const rows = [];
    const cap = q ? 12 : MV_MORE_N;
    for (const a of mvPing.mres) {
      const au = a && a.author ? String(a.author) : '';
      if (!au) continue;
      const k = nk(au);
      if (seen[k]) continue;
      seen[k] = 1;
      const self = !!me && k === me;
      rows.push('<button class="ms-i' + (self ? ' self' : '') + '" type="button"'
        + ' data-msa="' + esc(au) + '"' + (self ? ' disabled' : '') + '>'
        + '<b>' + esc(a.nickname || au) + '</b>'
        + '<i>' + esc(au) + '</i>'
        + '<span>' + (self ? '就是当前作者' : (lk ? '关联' : '投过去')) + '</span></button>');
      if (rows.length >= cap) break;
    }
    lEl.innerHTML = rows.length ? rows.join('')
      : '<div class="ms-e">' + (q ? '没找到匹配「' + esc(q) + '」的作者。'
        : '库里还没有可选的作者。') + '</div>';
    if (!q) sub = '最近加入的作者（' + rows.length + '）';
  }
  const subEl = document.getElementById('msMoreSub');
  if (subEl) subEl.textContent = sub;
}
function mvMoreToggle() {
  if (!mvPing) return;
  mvPing.more = !mvPing.more;
  const p = mvSendPanel();
  const qEl = document.getElementById('msMoreQ');
  if (qEl) mvPing.mq = qEl.value || '';
  if (mvPing.more) {
    mvSendRender();
    const qi = document.getElementById('msMoreQ');
    if (qi) { try { qi.focus(); } catch (e) {} }
    if (mvPing.mres === null) mvMoreLoad((mvPing.mq || '').trim());
  } else {
    mvPing.mres = null;
    mvPing.mq = '';
    mvSendRender();
  }
}

function mvSendRender() {
  if (!mvPing) return;
  clearTimeout(mvPing.timer);
  mvPing.done = true;
  mvPing.until = Date.now() + 3000;   // 3 秒内晚到的回执还补进列表（对方标签页可能正忙）
  const me = nk(S.author || '');
  const lk = mvPing.mode === 'link';
  const seen = Object.create(null);
  const rows = [];
  for (const it of mvPing.list) {
    const a = it && it.author ? String(it.author) : '';
    const k = nk(a);
    if (!a || seen[k]) continue;                // 同一个号开两个标签只留一个
    seen[k] = 1;
    rows.push({ author: a, nick: it.nick || '', self: !!me && k === me });
  }
  const body = rows.length
    ? rows.map((r) => '<button class="ms-i' + (r.self ? ' self' : '') + '" type="button"'
        + ' data-msa="' + esc(r.author) + '"' + (r.self ? ' disabled' : '') + '>'
        + '<b>' + esc(r.nick || r.author) + '</b>'
        + '<i>' + esc(r.author) + '</i>'
        + '<span>' + (r.self ? '就是当前作者' : (lk ? '关联' : '投过去')) + '</span></button>').join('')
    : '<div class="ms-e">没找到别的作者主页。'
      + '<b>两个标签页都要开着作者主页</b>，而且是同一个浏览器；'
      + '刚打开的那个可能还没加载完，稍等一下或再点一次「' + (lk ? '关联…' : '投给…') + '」。'
      + '也可以点下面的「更多」从库里所有作者中选。</div>';
  const p = mvSendPanel();
  const act = document.activeElement;
  const wasQ = !!(p && act && act.id === 'msMoreQ');
  const selS = wasQ ? act.selectionStart : 0;
  const selE = wasQ ? act.selectionEnd : 0;
  p.innerHTML = '<div class="ms-h">' + (lk ? '关联到哪个号' : '投给哪个主页')
    + '<em>共 ' + rows.length + ' 个</em>'
    + '<button class="ms-x" data-msx type="button" title="关闭">×</button></div>'
    + '<div class="ms-l">' + body + '</div>'
    + '<div class="ms-morebar"><button class="ms-more' + (mvPing.more ? ' on' : '') + '" data-msmore type="button"'
    + ' title="从库里所有作者中选一个：默认列出最近加入的几位，也可以搜索作者">'
    + (mvPing.more ? '收起作者 ▴' : '更多作者 ▾') + '</button>'
    + '<span class="ms-mtip">' + (mvPing.more
      ? '点击一行就' + (lk ? '关联' : '投过去')
      : '库里最近加入的作者 / 搜索作者') + '</span></div>'
    + (mvPing.more ? mvMoreBoxHTML() : '')
    + '<div class="ms-f">' + (lk
      ? '只挂同人异号，不动作品和文件'
      : '只搬文件，不请求线上') + '</div>';
  mvPlacePanel();
  mvMorePaint();
  if (wasQ) {
    const qi = document.getElementById('msMoreQ');
    if (qi) { try { qi.focus(); qi.setSelectionRange(selS, selE); } catch (e) {} }
  }
}

async function mvSendTo(to) {
  const ids = S.pick ? [...S.pick] : [];
  const from = S.author || '';
  if (!ids.length) { mvSendClose(); return toast('先勾选要移动的作品', 3000); }
  if (nk(to) === nk(from)) return toast('这就是当前这个作者', 2600);
  mvSendClose();
  const ok = await askConfirm({
    title: '投给「' + to + '」',
    text: '把选中的 ' + ids.length + ' 条作品的文件夹搬进「' + to + '」，文件名不改、目标目录没在就新建；'
      + '那个标签页开着的话会自动刷新。',
    ok: '投过去',
  });
  if (!ok) return;
  toast('正在投给「' + to + '」…', 3600);
  const d = await post('/api/move', { ids, to })
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  if (!d || !d.ok) { toast('没投成：' + ((d && d.error) || '移动失败'), 6000); return; }
  const r = await mvRetryRename(d, to, false);        // 同名冲突 → 问是否重命名移入
  resetAuthorRootAfterMove();   // 移档后回到「全部根目录」+ 清根目录分布缓存
  const errs = r.errors || [];
  const moved = r.moved || ids.length;
  try {
    localStorage.setItem(MV_DONE, JSON.stringify({
      from: from, to: r.to || to, n: moved, t: Date.now(),
    }));
  } catch (e) {}
  toast('已投给「' + (r.to || to) + '」' + moved + ' 条'
    + (errs.length ? '，' + errs.length + ' 条没动：' + errs[0] : ''), 7000);
  if (S.pick) exitPick();
  loadList(true).then(() => { renderGrid(); loadStats(); });
}

/* 「关联…」点中一个号：只把两个号在库里挂成同人异号（/api/dy/author/link），
   作品、文件都不动。后端先按 key / dy_id 解析到库里已有账号，不会新建重复资料。 */
async function mvLinkTo(to) {
  const from = S.author || '';
  if (!from) return toast('这页不是作者主页，关联要有当前作者', 3600);
  if (nk(to) === nk(from)) return toast('这就是当前这个作者', 2600);
  mvSendClose();
  const ok = await askConfirm({
    title: '关联「' + to + '」',
    text: '把「' + from + '」和「' + to + '」在库里挂成同人异号（一个账号组）。\n'
      + '作品和文件都不动；作者页顶部会多一个切换下拉，两个号看到同一份列表。',
    ok: '关联',
  });
  if (!ok) return;
  const d = await post('/api/dy/author/link', { author: from, id: to })
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  if (!d || !d.ok) { toast('没关联成：' + ((d && d.error) || '关联失败'), 6000); return; }
  linksCache = { author: '', data: null };     // 关联变了，chips 缓存全部作废
  loadLinks(true);
  loadAuthorInfo();
  try {
    localStorage.setItem(MV_LINK, JSON.stringify({ from: from, to: to, t: Date.now() }));
  } catch (e) {}
  toast(d.note || ('已关联：' + from + ' ↔ ' + to), 7000);
  if (S.pick) exitPick();
}

/* ---------- 跨页收尾 + 一次性 ping 的收发（都挂在这条 storage 监听上） ---------- */
window.addEventListener('storage', (e) => {
  if (e.key === MV_KEY && !e.newValue) mvTipOff();      // 对面已经吃掉了
  /* 别的标签页在问「谁开着作者主页」→ 我在作者页就报个名（不写回执、不留状态） */
  if (e.key === MV_ASK && e.newValue) {
    let q = null;
    try { q = JSON.parse(e.newValue); } catch (err) { q = null; }
    if (q && q.nonce && Date.now() - (q.t || 0) < 10000) {
      const who = mvTarget();
      if (who) {
        const key = MV_HERE + ':' + q.nonce + ':' + Math.random().toString(36).slice(2, 7);
        try {
          localStorage.setItem(key, JSON.stringify({
            author: who,
            nick: (S.authorInfo && (S.authorInfo.nickname || S.authorInfo.nick)) || '',
            t: Date.now(),
          }));
        } catch (err) {}
      }
    }
    return;
  }
  /* 源页：收同一次 ping 的报名 */
  if (mvPing && e.key && e.key.indexOf(MV_HERE + ':' + mvPing.nonce + ':') === 0 && e.newValue) {
    let d = null;
    try { d = JSON.parse(e.newValue); } catch (err) { d = null; }
    if (d && d.author) {
      mvPing.keys.push(e.key);
      const dup = mvPing.list.some((x) => nk(x.author) === nk(d.author));
      if (!dup) {
        mvPing.list.push(d);
        // 450ms 已经出过列表了，但对方标签页忙、回执晚到 —— 3 秒内补进列表
        if (mvPing.done && Date.now() < (mvPing.until || 0)) mvSendRender();
      }
    }
    return;
  }
  /* 别的标签页把这一页的作者关联成了同人异号 → 刷新头部切换下拉 */
  if (e.key === MV_LINK && e.newValue) {
    let ln = null;
    try { ln = JSON.parse(e.newValue); } catch (err) { ln = null; }
    const me = nk(S.author || '');
    if (ln && ln.t && Date.now() - ln.t < 20000 && me
        && (nk(ln.to) === me || nk(ln.from) === me)) {
      linksCache = { author: '', data: null };
      if (S.mode === 'author') { loadLinks(true); loadAuthorInfo(); }
      toast('已和「' + (nk(ln.to) === me ? ln.from : ln.to) + '」关联为同人异号', 6000);
    }
    return;
  }
  if (e.key !== MV_DONE || !e.newValue) return;
  let d = null;
  try { d = JSON.parse(e.newValue); } catch (err) { return; }
  if (!d) return;
  // 搬走的那一头：收尾 + 刷新
  if (d.from && nk(d.from) === nk(S.author || '')) {
    mvTipOff();
    if (S.pick) exitPick();
    resetAuthorRootAfterMove();
    toast('已移走 ' + d.n + ' 条到「' + d.to + '」', 6000);
    loadList(true).then(() => { renderGrid(); loadStats(); });
    return;
  }
  // 收到的那一头（拖拽落下来 / 被「投给…」投中）：直接刷新，不用手动重载
  if (d.to && nk(d.to) === nk(S.author || '')) {
    resetAuthorRootAfterMove();
    toast('从「' + (d.from || '另一个主页') + '」移来 ' + d.n + ' 条', 6000);
    loadList(true).then(() => { renderGrid(); loadStats(); });
  }
});

function exitPickKeepBar() {
  // 「清空」只取消勾选，不退出多选
  el.grid.querySelectorAll('.card.picked').forEach((c) => c.classList.remove('picked'));
  el.grid.querySelectorAll('.pure-item.picked').forEach((c) => c.classList.remove('picked'));
  syncPickBar();
}

if (el.moveModal) {
  el.moveModal.addEventListener('click', (e) => {
    if (e.target.closest('[data-mvcancel]')) mvClose();
    const sg = e.target.closest('[data-mva]');
    if (sg) {
      el.mvTo.value = sg.dataset.mva;
      el.mvSug.innerHTML = '';
      try { el.mvTo.focus(); } catch (err) {}
    }
  });
  el.mvOk.onclick = () => mvSubmit();
  el.mvTo.addEventListener('input', () => {
    clearTimeout(mvTimer);
    mvTimer = setTimeout(mvSuggest, 220);
  });
  el.mvTo.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); mvSubmit(); }
    if (e.key === 'Escape') { e.preventDefault(); mvClose(); }
  });
  document.addEventListener('keydown', (e) => {
    if (!el.moveModal || el.moveModal.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); mvClose(); }
  }, true);
}

/* ══════════════════════════════════════════════════════════
   找同源作者（文件夹级比对，转 Drecall /api/folder_match）
   ══════════════════════════════════════════════════════════
   一个抖音号在磁盘上就是一个目录。Drecall 早就有「给一个文件夹，找出库里跟它
   多处相似的其它文件夹」这个能力（/api/folder_match，桌面版 sortFile 找同源
   文件夹用的），这里只是把作者接上去：作者 → 目录 → 比对 → 命中的目录再翻回
   库里的号。

   三条口径（改之前先读）：
   · **同源 ≠ 同人**。搬运号、二创号、同一个人的小号都会命中，所以结果只当候选，
     要不要并进「同人异号」必须人点（走 /api/dy/author/link，和「＋加关联账号」
     同一条路，绝不自动关联）。
   · 一个号散在多个目录时只比**作品最多**那个，其余放在下拉里可切 —— 每切一次
     都要全库扫一遍（3~5 秒），不默认全跑。
   · 证据缩略图来自 Drecall 的 /api/thumb（它自己的帧索引），跟本地库的 /thumb
     不是一套；Drecall 没开时这层整体不可用（后端会给明确错误）。
    */
const SAME_SCORES = [0.95, 0.9, 0.85, 0.8];

function sameOpen(author) {
  const a = String(author || S.author || '').trim();
  if (!a) return;
  if (el.askModal && !el.askModal.hidden) askClose(false);
  S.same = { author: a, dir: '', min_score: 0.9, min_files: 2, data: null,
             loading: false, err: '' };
  el.sameTitle.textContent = '找同源作者 · ' + a;
  el.sameHd.innerHTML = '';
  el.sameBody.innerHTML = '<div class="same-tip">先找这个号在磁盘上的目录…</div>';
  el.sameModal.hidden = false;
  sameLoad();
}

function sameClose() {
  if (!el.sameModal || el.sameModal.hidden) return;
  el.sameModal.hidden = true;
  S.same = null;
}

async function sameLoad() {
  const st = S.same;
  if (!st || st.loading) return;
  st.loading = true;
  st.err = '';
  samePaint();
  el.sameBody.innerHTML = '<div class="same-tip">正在比对… Drecall 要扫一遍全库，通常几秒</div>';
  const q = new URLSearchParams({
    author: st.author, min_score: st.min_score, min_files: st.min_files, limit: 30,
  });
  if (st.dir) q.set('dir', st.dir);
  let d = null;
  try {
    d = await api('/api/author/same?' + q.toString());
  } catch (e) {
    d = { ok: false, error: String((e && e.message) || e) };
  }
  if (S.same !== st) return;          // 面板关了/换人了
  st.loading = false;
  const prevDirs = (st.data && st.data.dirs) || [];
  st.data = d;
  // 出错时后端只回 error，不带 dirs —— 别把已经知道的目录丢掉，
  // 否则顶部变成「（还没有目录）」，看着像号没下载过
  if (d && !(d.dirs && d.dirs.length) && prevDirs.length) d.dirs = prevDirs;
  st.err = d && d.ok ? '' : ((d && d.error) || '比对失败');
  if (d && d.dir) st.dir = d.dir;
  samePaint();
  sameRender();
}

function samePaint() {
  const st = S.same;
  if (!st || !el.sameHd) return;
  const d = st.data || {};
  const dirs = (d.dirs && d.dirs.length) ? d.dirs : (st.dir ? [{ dir: st.dir, name: st.dir, n: 0 }] : []);
  const dopts = dirs.map((x) => {
    const nm = x.name || x.dir;
    return `<option value="${esc(x.dir)}"${x.dir === st.dir ? ' selected' : ''}>${esc(nm)}${
      x.n ? ' · ' + x.n + ' 条作品' : ' · 没有入库作品'}</option>`;
  }).join('');
  const sopts = SAME_SCORES.map((v) =>
    `<option value="${v}"${Math.abs(v - st.min_score) < 1e-6 ? ' selected' : ''}>≥ ${v.toFixed(2)}${
      v === 0.9 ? '（默认）' : ''}</option>`).join('');
  const n = (d.candidates || []).length;
  el.sameHd.innerHTML = `
    <div class="same-row">
      <label class="same-lb">比对目录</label>
      <select class="same-sel same-dir" id="sameDir" ${dirs.length > 1 ? '' : 'disabled title="这个号只有一个目录"'}>${dopts || '<option>（还没有目录）</option>'}</select>
    </div>
    <div class="same-row">
      <label class="same-lb">相似度</label>
      <select class="same-sel" id="sameScore">${sopts}</select>
      <label class="same-ck"><input type="checkbox" id="sameMin2"${st.min_files > 1 ? ' checked' : ''}>至少 2 个文件对上</label>
      <span class="same-sp"></span>
      <button class="same-go" id="sameRun"${st.loading ? ' disabled' : ''}>${st.loading ? '比对中…' : '重新比对'}</button>
    </div>
    <div class="same-note">${d.ok
      ? `比了 ${d.files || 0} 个文件（取 ${d.queried || 0} 个代表帧），命中 ${n} 个目录 · 用时 ${((d.elapsed_ms || 0) / 1000).toFixed(1)}s${
        // 比对前会顺手让 Drecall 建一次索引（新归档的作品才搜得到）；没变动通常 1s 内，
        // 慢的时候让人知道这 1s 花在哪了
        (d.idx && d.idx.ms >= 200) ? `（含建索引 ${(d.idx.ms / 1000).toFixed(1)}s）` : ''}`
      : '同源只是「画面高度重合」：搬运号、二创号、自己的小号都会命中，认不认由你定。'}</div>`;
  const sd = $('#sameDir');
  if (sd) sd.onchange = () => { st.dir = sd.value; sameLoad(); };
  const ss = $('#sameScore');
  if (ss) ss.onchange = () => { st.min_score = Number(ss.value) || 0.9; sameLoad(); };
  const m2 = $('#sameMin2');
  if (m2) m2.onchange = () => { st.min_files = m2.checked ? 2 : 1; sameLoad(); };
  const run = $('#sameRun');
  if (run) run.onclick = () => sameLoad();
}

function sameRowHTML(c, i) {
  const a0 = (c.authors && c.authors[0]) || null;
  const key = a0 ? a0.author : (c.guess || '');
  const nick = (a0 && a0.nickname) || '';
  const id = (a0 && a0.dy_id) || c.guess || '';
  const title = nick || key || c.name || '（不认识这个目录）';
  const pct = Math.round((Number(c.best) || 0) * 1000) / 10;
  const ava = a0
    ? `<img class="same-ava" src="/avatar/${encodeURIComponent(key)}.svg" alt="">`
    : '<span class="same-ava none"><svg class="i"><use href="#i-user"/></svg></span>';
  const badges = [];
  if (a0 && a0.self) badges.push('<span class="same-bdg self">就是本号</span>');
  if (a0 && a0.linked) badges.push('<span class="same-bdg ok">已在同人异号</span>');
  if (a0 && a0.gone) badges.push('<span class="same-bdg bad">线上已注销/封号</span>');
  if (!c.in_lib) badges.push('<span class="same-bdg unk">不在本地库</span>');
  // 证据缩略图是**候选目录那一侧**的画面（后端从 evidence_rev 的 query_frame_id 取）；
  // 悬停提示带上「像你的哪一条」，方便对照
  const ev = (c.evidence || []).slice(0, 4).map((x) => {
    const pc = Math.round((Number(x.score) || 0) * 1000) / 10;
    const tip = [x.name || '这条', pc + '%', x.src ? '像你的 ' + x.src : '']
      .filter(Boolean).join(' · ');
    return `<span class="same-th" title="${esc(tip)}">${
      x.thumb ? `<img src="${esc(x.thumb)}" alt="" loading="lazy">` : ''}</span>`;
  }).join('');
  const acts = [];
  if (a0 && !a0.self) {
    acts.push(`<button class="same-btn" data-sgo="${esc(key)}">进主页</button>`);
    if (!a0.linked) acts.push(`<button class="same-btn primary" data-slink="${esc(key)}">设为同人异号</button>`);
  }
  if (!a0 && c.guess) {
    acts.push(`<button class="same-btn" data-sgo="${esc(c.guess)}">按「${esc(c.guess)}」进主页</button>`);
  }
  return `<div class="same-item${a0 && a0.self ? ' is-self' : ''}">
    <div class="same-top">
      ${ava}
      <div class="same-who">
        <div class="same-nm">${esc(title)} ${badges.join('')}</div>
        <div class="same-sub">${id ? '抖音号 ' + esc(id) : '（目录名不是号，库里也没有对应作品）'}${
          a0 ? ` · 库里 ${a0.n} 条` : ''}</div>
        <div class="same-path" title="${esc(c.dir)}">${esc(c.dir)}</div>
      </div>
      <div class="same-pct"><b>${pct}%</b><span>${c.matched || 0} 个对上</span></div>
    </div>
    ${ev ? `<div class="same-ev">${ev}</div>` : ''}
    ${acts.length ? `<div class="same-act">${acts.join('')}</div>` : ''}
  </div>`;
}

function sameRender() {
  const st = S.same;
  if (!st || !el.sameBody) return;
  if (st.loading) return;
  if (st.err) {
    el.sameBody.innerHTML = `<div class="same-tip bad">${esc(st.err)}</div>`;
    return;
  }
  const cs = (st.data && st.data.candidates) || [];
  if (!cs.length) {
    el.sameBody.innerHTML = `<div class="same-tip">没找到同源目录。<br>
      可能是这个号的作品都是原创/首发，或者相似度门槛太高 —— 把「相似度」调到 0.85、
      勾掉「至少 2 个文件对上」再试一次；还不行就说明 Drecall 里这些文件还没建索引。</div>`;
    return;
  }
  el.sameBody.innerHTML = cs.map(sameRowHTML).join('');
}

/* 面板交互：关窗 / Esc / 行内按钮（委托） */
if (el.sameModal) {
  el.sameModal.addEventListener('click', (e) => {
    if (e.target.closest('[data-sclose]')) { sameClose(); return; }
    const go = e.target.closest('[data-sgo]');
    if (go) { sameClose(); goAuthor(go.dataset.sgo); return; }
    const lk = e.target.closest('[data-slink]');
    if (lk) sameLink(lk.dataset.slink, lk);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !el.sameModal || el.sameModal.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    sameClose();
  }, true);
}

async function sameLink(key, btn) {
  const st = S.same;
  if (!st || !key) return;
  if (btn) { btn.disabled = true; btn.textContent = '关联中…'; }
  const d = await post('/api/dy/author/link', { author: st.author, id: key }).catch((e) => ({ ok: false, error: String(e.message || e) }));
  if (btn) { btn.disabled = false; btn.textContent = '设为同人异号'; }
  if (!d || !d.ok) return toast((d && d.error) || '关联失败');
  toast(d.note || ('已关联：' + key));
  const c = ((st.data && st.data.candidates) || []).find((x) => (x.authors[0] || {}).author === key);
  if (c && c.authors[0]) c.authors[0].linked = true;
  sameRender();
  loadLinks(true);            // 头部「同人异号」下拉立刻多一项
  if (S.mode === 'author' && S.author === st.author) {
    S.authorInfo = null;
    loadAuthorInfo();
  }
}

/* 作者页「纯图」：不入库的孤立图片（老下载器 `号 (N).jpg`，扫描不收、播放页看不到）。
   /api/pureimg 按号现取（后端 60s 缓存），前端也按号记一份，切回不再请求。 */
async function loadPureImgs(force) {
  const who = S.author;
  if (!who) return;
  if (!force && S.pureImgs && S.pureImgs.author === who) return;
  const d = await api('/api/pureimg?author=' + encodeURIComponent(who)).catch(() => null);
  if (S.author !== who || S.authorTab !== 'img') return;   // 人/页签已经切走
  S.pureImgs = { author: who, items: (d && d.items) || [] };
  renderGrid();
}

function pureGridHTML() {
  const items = pvItems();
  if (!items.length) {
    const sc = S.authorScope || 'all';
    const tip = sc === 'mine'
      ? '这个号没有「仅本号」的纯图（切到「全部」或「共有」看看）'
      : sc === 'shared'
        ? '这个号没有「共有」的纯图（切到「全部」或「仅本号」看看）'
        : '这个号目录下没有不入库的孤立图片';
    return `<div class="pure-empty">${tip}</div>`;
  }
  // 纯图页签也能批量移档：多选态下每张图左上角给勾选圈，点图 = 勾选/取消（不放大）
  const picking = !!S.pick && S.mode === 'author' && S.authorTab === 'img';
  return items.map((x, i) => {
    const src = pvSrc(x);
    const key = String(x.p || '');
    const picked = picking && S.pick.has(key);
    // 用 <a> 而不是 <button>：手机上长按还能「存储图片」。
    // 点击由 #grid 的委托接住 → 页内放大，不跳新标签。
    return `<a class="pure-item${picking ? ' picking' : ''}${picked ? ' picked' : ''}" href="${src}" data-pi="${i}" data-pp="${esc(key)}"${picking ? ' draggable="false"' : ''} title="${esc(x.n)}">
      ${picking ? '<span class="pickck"></span>' : ''}
      <img loading="lazy" src="${src}" alt=""${picking ? ' draggable="false"' : ''}></a>`;
  }).join('');
}

/* ── 纯图页内大图：像播放页一样在当前页放大，左右切图 ──
   用户原话「点进去就像播放视频一样在页内放大」：不新开标签、不离开作者页。 */
function pvItems() {
  const all = (S.pureImgs && S.pureImgs.author === S.author && S.pureImgs.items) || [];
  // 「同人异号」旁边的 全部 / 仅本号 / 共有 对纯图同样生效（与作品 scope 口径一致）：
  //   mine = 文件名里只有本号；shared = 多号共有且含本号；other = 关联号自己的（只在全部里出现）
  const sc = S.authorScope || 'all';
  if (sc === 'all') return all;
  return all.filter((x) => (x.s || 'mine') === sc);
}
function pvSrc(x) {
  return '/api/raw?p=' + encodeURIComponent(x.p);
}
function pvRender() {
  const items = pvItems();
  if (!items.length) return pvClose();
  const i = Math.min(Math.max(S.pv || 0, 0), items.length - 1);
  S.pv = i;
  const x = items[i] || {};
  el.pvImg.src = pvSrc(x);
  el.pvName.textContent = x.n || '';
  el.pvIdx.textContent = (i + 1) + ' / ' + items.length;
  el.pvPrev.hidden = i <= 0;
  el.pvNext.hidden = i >= items.length - 1;
}
function pvStep(d) {
  const items = pvItems();
  const n = Math.min(Math.max((S.pv || 0) + d, 0), items.length - 1);
  if (n === S.pv) return;
  S.pv = n;
  pvRender();
}
function pvOpen(i) {
  if (!pvItems().length) return;
  S.pv = i || 0;
  el.pureView.hidden = false;
  document.body.classList.add('pv-open');
  pvRender();
  window.addEventListener('keydown', pvKey);
}
function pvClose() {
  if (!el.pureView || el.pureView.hidden) return;
  el.pureView.hidden = true;
  document.body.classList.remove('pv-open');
  el.pvImg.removeAttribute('src');    // 别让几 MB 的大图一直挂着
  window.removeEventListener('keydown', pvKey);
}
function pvKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); pvClose(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); pvStep(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); pvStep(1); }
}
/* 手机：左右滑切图；点空白关掉（图片本身不关，方便长按保存） */
function bindPureView() {
  if (!el.pureView || el.pureView.dataset.bound) return;
  el.pureView.dataset.bound = '1';
  el.pvClose.onclick = pvClose;
  el.pvPrev.onclick = (e) => { e.stopPropagation(); pvStep(-1); };
  el.pvNext.onclick = (e) => { e.stopPropagation(); pvStep(1); };
  el.pureView.addEventListener('click', (e) => {
    if (e.target === el.pureView) pvClose();
  });
  let tx = 0, ty = 0;
  el.pureView.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    if (!t) return;
    tx = t.clientX; ty = t.clientY;
  }, { passive: true });
  el.pureView.addEventListener('touchend', (e) => {
    const t = (e.changedTouches || [])[0];
    if (!t) return;
    const dx = t.clientX - tx, dy = t.clientY - ty;
    // 横向位移够大、且明显比纵向大，才算翻页手势（否则是竖划误触）
    if (Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      pvStep(dx < 0 ? 1 : -1);
    }
  }, { passive: true });
}
bindPureView();

/* 筛选面板：展开/收起、分段条件、关键字、重置。**作者页和推荐页共用**，
   差别只在「状态桶 / id 前缀」（AF_AUTHOR / AF_REC）。
   每次 renderGrid 都会重建头部 DOM，所以这里总是重新绑（绑定是幂等的）。 */
let afKwTimer = 0;
function bindAfPanel(p) {
  const d = p || AF_AUTHOR;
  const P = d.inp;
  const btn = $('#' + d.btn);
  const pop = $('#' + d.pop);
  if (!btn || !pop) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    S[d.open] = !S[d.open];
    pop.hidden = !S[d.open];
    btn.classList.toggle('open', S[d.open]);
    if (S[d.open]) {
      const kw = $('#' + P + 'Kw');
      if (kw) kw.focus();
    }
  };
  pop.onclick = (e) => e.stopPropagation();
  $$('[data-af]', pop).forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.af;
      const v = b.dataset.av || '';
      const st = afBag(d);
      st[k] = st[k] === v ? '' : v;       // 再点一次同一个 = 取消
      // 「时间」快捷档和日期区间互斥：选了快捷档就清掉手填的区间，否则两个条件
      // 一叠加，用户看到的条数跟他点的那一下没关系（最常见是「近7天 + 10月」= 0 条）
      if (k === 'age' && st[k]) { st.dfrom = ''; st.dto = ''; }
      loadList(true).then(renderGrid);
    };
  });
  // 日期区间：change 才提交（别在 input 上跑，选年份时会把每次翻页都当一次筛选）
  const fromIn = $('#' + P + 'From'), toIn = $('#' + P + 'To');
  const applyDate = () => {
    const st = afBag(d);
    let a = (fromIn && fromIn.value) || '';
    let b = (toIn && toIn.value) || '';
    if (a && b && a > b) { const t = a; a = b; b = t; }   // 起止填反了自动换过来
    st.dfrom = a; st.dto = b;
    if (a || b) st.age = '';
    loadList(true).then(renderGrid);
  };
  if (fromIn) fromIn.onchange = applyDate;
  if (toIn) toIn.onchange = applyDate;
  const clearDate = $('#' + P + 'ClearDate');
  if (clearDate) clearDate.onclick = () => {
    const st = afBag(d);
    st.dfrom = ''; st.dto = '';
    loadList(true).then(renderGrid);
  };
  const kwIn = $('#' + P + 'Kw');
  if (kwIn) {
    kwIn.oninput = () => {
      clearTimeout(afKwTimer);
      afKwTimer = setTimeout(() => {
        afBag(d).kw = kwIn.value.trim();
        loadList(true).then(renderGrid);
      }, 320);
    };
    kwIn.onkeydown = (e) => {
      if (e.key === 'Enter') {
        clearTimeout(afKwTimer);
        afBag(d).kw = kwIn.value.trim();
        loadList(true).then(renderGrid);
      }
      if (e.key === 'Escape') { S[d.open] = false; renderGrid(); }
    };
  }
  const rs = $('#' + P + 'Reset');
  if (rs) rs.onclick = () => {
    S[d.bag] = Object.assign({}, AF_DEF);
    loadList(true).then(renderGrid);
  };
}
function bindAuthorFilter() {
  bindAfPanel(AF_AUTHOR);
  // 作品区「搜文件名」输入框：输入停顿 280ms 自动筛（回车立即 / Esc 清空）；
  // 重画头部会换掉这个 input，提交后把焦点和光标放回新框，边打字边筛不丢焦点
  const fi = document.getElementById('ahFname');
  if (fi) {
    let ft = 0;
    const commit = () => {
      clearTimeout(ft);
      if ((fi.value || '') === S.authorFname) return;
      S.authorFname = fi.value || '';       // 不 trim：文件名常带空格，边打边筛不能吃掉空格
      loadList(true).then(() => {
        renderGrid();
        const ne = document.getElementById('ahFname');
        if (ne && S.mode === 'author' && (S.authorTab || 'local') === 'local') {
          try { ne.focus(); const n = ne.value.length; ne.setSelectionRange(n, n); } catch (e) {}
        }
      });
    };
    fi.oninput = () => { clearTimeout(ft); ft = setTimeout(commit, 280); };
    fi.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(ft); commit(); }
      else if (e.key === 'Escape') { clearTimeout(ft); fi.value = ''; commit(); }
    };
  }
  // 根目录下拉：选了就按 videos.root 筛；选项来自 /api/roots/used（只列这个号有作品的根）
  const rs = document.getElementById('ahRoot');
  if (rs) {
    rs.value = S.authorRoot || '';
    rs.onchange = () => {
      S.authorRoot = rs.value || '';
      loadList(true).then(renderGrid);
    };
  }
  // 当前号/scope 的根目录分布还没拉过（或移档后失效）→ 异步拉一次刷新选项
  if (!rootsUsedCache || rootsUsedCache.key !== rootsUsedKey()) ensureRootNames();
}

/* 点面板外面收起（只在展开时才挂，避免全局多余监听） */
document.addEventListener('click', () => {
  [AF_AUTHOR, AF_REC].forEach((d) => {
    if (!S[d.open]) return;
    S[d.open] = false;
    const pop = $('#' + d.pop);
    const btn = $('#' + d.btn);
    if (pop) pop.hidden = true;
    if (btn) btn.classList.remove('open');
  });
  // 排序下拉：点外面收起（触发器/选项自己 stopPropagation，不会被这里误关）
  $$('.sort-dd-menu').forEach((m) => { m.hidden = true; });
});

/* ───────────── 抖音真实作品（作者页第二个标签，内嵌列表） ───────────── */
function fmtNum(n) {
  n = Number(n) || 0;
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

function dyCardHTML(x, i) {
  const dt = x.at ? new Date(x.at * 1000) : null;
  const date = dt ? `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}` : '';
  const nImg = (x.imgs || []).length;
  // 左下角的心是**抖音线上**的赞（数量 + 已赞亮红），右上角是**本地**标记（本地赞 / 本地收藏）
  const digg = `<svg class="i" viewBox="0 0 24 24" style="stroke:none;fill:currentColor"><path d="M12 21s-7.4-4.6-9.8-9.2C.6 8.9 2.2 5.5 5.4 5.1c1.9-.2 3.6.7 4.6 2.2h4c1-1.5 2.7-2.4 4.6-2.2 3.2.4 4.8 3.8 3.2 6.7C19.4 16.4 12 21 12 21z"/></svg>${fmtNum(x.digg)}`;
  const nimg = nImg
    ? `<span class="dyw-nimg"><svg class="i" viewBox="0 0 24 24"><rect x="3.2" y="4.6" width="12.4" height="14.8" rx="2"/><path d="M18.4 7.2l2.4-1.1v11.8l-2.4-1.1z"/></svg>${nImg} 图</span>`
    : '';
  const localLiked = !!(x.liked_local !== undefined ? x.liked_local : x.liked);
  // 注意：class 只能用 mk-like / mk-fav —— 全局 .like 是卡片左下角的点赞数角标（position:absolute），
  // 以前写成 dyw-mark like 被它带跑，心被甩到封面外面再被 overflow 裁掉，看起来就是「没亮红」
  const marks = `${localLiked ? '<span class="dyw-mark mk-like" title="本地已赞（存在本机，不是抖音线上状态）"><svg class="i" viewBox="0 0 24 24" style="stroke:none;fill:currentColor"><path d="M12 21s-7.4-4.6-9.8-9.2C.6 8.9 2.2 5.5 5.4 5.1c1.9-.2 3.6.7 4.6 2.2h4c1-1.5 2.7-2.4 4.6-2.2 3.2.4 4.8 3.8 3.2 6.7C19.4 16.4 12 21 12 21z"/></svg></span>' : ''}${x.faved ? '<span class="dyw-mark mk-fav" title="本地已收藏"><svg class="i" viewBox="0 0 24 24" style="stroke:none;fill:currentColor"><path d="M12 2.6l2.9 5.9 6.5.9-4.7 4.6 1.1 6.4L12 17.4l-5.8 3-1.1-6.4L.4 9.4l6.5-.9z"/></svg></span>' : ''}`;
  // 点卡片直接在站内播（视频走 <video>，图文左右翻图），不跳抖音详情页
  return `<button class="dyw-card" data-di="${i}" title="${esc(x.desc || '')}">
    <div class="dyw-cover">${x.cover
      ? `<img src="${esc(x.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : '<span class="dyw-noimg">无封面</span>'}
      ${nimg}
      <div class="dyw-badges">${marks}</div>
      <span class="dyw-play ${x.digged ? 'on' : ''}" title="抖音线上点赞">${digg}</span>
    </div>
    <div class="dyw-desc">${esc(x.desc || '（无文案）')}</div>
    <div class="dyw-meta"><span>${date}</span></div>
  </button>`;
}

function dyWorksHTML() {
  const st = S.dyw;
  if (!st) return '<div class="dyw-tip">正在从抖音拉作品列表…</div>';
  if (st.err) return `<div class="dyw-tip bad">${esc(st.err)}</div>`;
  const items = st.items || [];
  if (!items.length) {
    return `<div class="dyw-tip">${st.loading ? '正在从抖音拉作品列表…' : '这个号没有公开作品，或者接口这次没给数据'}</div>`;
  }
  const foot = st.loading
    ? '<div class="dyw-more"><button disabled>加载中…</button></div>'
    : (st.hasMore
      ? '<div class="dyw-more"><button id="dywMore">加载更多</button></div>'
      : `<div class="dyw-more"><span class="dyw-dim">已加载全部 ${items.length} 条</span></div>`);
  return items.map((x, i) => dyCardHTML(x, i)).join('') + foot;
}

async function loadDyWorks(reset) {
  if (S.authorTab !== 'dy') return;
  // sec_uid 不能从「本地第一条作品」借：本地 0 个作品的号（例如刚关联进来的
  // 29017216537）S.list 是空的，以前 `S.list[0].sec_uid` 取不到就直接 return，
  // 请求一条都没发出去，界面永远停在「正在从抖音拉作品列表…」。
  // 真要判断有没有 sec_uid 交给后端（它从 profiles 查），这里只看头部资料：
  // 资料已回来且明确没 sec_uid 才提前给提示，不再白跑一趟接口。
  const info = (S.authorInfo && S.authorInfo.author === S.author) ? S.authorInfo : null;
  if (info && info.has_profile && !info.sec_uid) {
    S.dyw = { author: S.author, cursor: 0, hasMore: false, n: 0, items: [], loading: false,
              err: '这个号还没有 sec_uid，先点「补全资料」抓一次' };
    renderGrid();
    return;
  }
  if (!S.dyw || S.dyw.author !== S.author) reset = true;
  if (reset) S.dyw = { author: S.author, cursor: 0, hasMore: false, n: 0, items: [], loading: false, err: '' };
  const st = S.dyw;
  if (st.loading) return;
  st.loading = true;
  st.err = '';
  renderGrid();
  const cur = reset ? 0 : st.cursor;
  const d = await api(`/api/dy/posts?author=${encodeURIComponent(S.author)}&cursor=${cur}`).catch(() => null);
  st.loading = false;
  if (!d || !d.ok) {
    st.err = (d && d.error) || '拉取失败';
    renderGrid();
    return;
  }
  st.cursor = d.cursor || 0;
  st.hasMore = !!d.has_more;
  if (d.works) {
    st.works = d.works;
    if (S.list[0]) S.list[0].works = d.works;
  }
  st.items = reset ? (d.items || []) : st.items.concat(d.items || []);
  st.n = st.items.length;
  renderGrid();
}

el.followGrid.addEventListener('click', async (e) => {
  const un = e.target.closest('[data-unfollow]');
  if (un) {
    e.stopPropagation();
    const a = un.dataset.unfollow;
    await post('/api/follow', { author: a, on: false }).catch(() => {});
    S.follow = S.follow.filter((x) => x.author !== a);
    if (S.meData) S.meData.followed = Math.max(0, (S.meData.followed || 1) - 1);
    renderGrid();
    loadStats();
    return;
  }
  const card = e.target.closest('[data-author]');
  if (card) goAuthor(card.dataset.author);
});

el.grid.addEventListener('click', async (e) => {
  // 「待更新」列表里铺的是作者卡：点一项 = 开线上主页 + 从队列删 + 进本地主页
  const wc = e.target.closest ? e.target.closest('.watch-card') : null;
  if (wc) {
    e.preventDefault();
    e.stopPropagation();
    openWatchItem(wc.dataset.watch);
    return;
  }
  // 批量移档多选中：点卡片 = 勾选/取消（不进播放，也不触发卡片上的点赞/删除热区）
  if (S.pick) {
    const pc = e.target.closest('.card');
    if (pc) {
      e.preventDefault();
      e.stopPropagation();
      togglePick(pc.dataset.id);
      return;
    }
    // 纯图页签多选：点纯图 = 勾选/取消（不放大）
    const pp = e.target.closest('.pure-item');
    if (pp) {
      e.preventDefault();
      e.stopPropagation();
      togglePick(pp.dataset.pp || '');
      return;
    }
  }
  // 纯图：页内放大，不新开标签（<a href> 只是给长按/右键留个真实地址）
  const pi = e.target.closest('[data-pi]');
  if (pi) {
    e.preventDefault();
    pvOpen(Number(pi.dataset.pi) || 0);
    return;
  }
  const delBtn = e.target.closest('[data-del]');
  if (delBtn) {
    e.stopPropagation();
    const id = delBtn.dataset.del;
    await post('/api/progress', { id, del: true }).catch(() => {});
    S.list = S.list.filter((x) => x.id !== id);
    S.total = S.list.length;
    renderGrid();
    return;
  }
  const likeBtn = e.target.closest('[data-liked]');
  if (likeBtn) {
    e.stopPropagation();
    const id = likeBtn.dataset.liked;
    const it = S.list.find((x) => x.id === id);
    if (!it) return;
    it.liked = !it.liked;
    likeBtn.classList.toggle('on', it.liked);
    await post('/api/like', { id, on: it.liked, info: it._ext ? markInfo(it) : undefined }).catch(() => {});
    loadStats();
    if (!it.liked && S.mode === 'liked' && (S.markScope.liked || 'local') === 'local') {
      S.list = S.list.filter((x) => x.id !== id);
      renderGrid();
    }
    return;
  }
  const favBtn = e.target.closest('[data-fav]');
  if (favBtn) {
    e.stopPropagation();
    const id = favBtn.dataset.fav;
    const it = S.list.find((x) => x.id === id);
    if (!it) return;
    it.fav = !it.fav;
    favBtn.classList.toggle('on', it.fav);
    await post('/api/fav', { id, on: it.fav }).catch(() => {});
    if (S.mode === 'fav' && !it.fav) {
      S.list = S.list.filter((x) => x.id !== id);
      renderGrid();
    }
    loadStats();
    return;
  }
  if (e.target.closest('.author-hero') || e.target.closest('.ah-tabs')) return;
  // 卡片上的 @作者：点它进作者主页（本地没档案的抖音作者 → 去抖音主页），不触发播放。
  // 顺带带上这张卡的作品 id：进了主页后滚动定位到它（搜索结果点进的主页也落在对应作品上）。
  const at = e.target.closest('.at-author');
  if (at) {
    e.stopPropagation();
    if (at.dataset.author) {
      const c0 = at.closest('.card');
      goAuthor(at.dataset.author, false, (c0 && c0.dataset.id) || '');
    }
    else if (at.dataset.dyUser) window.open(at.dataset.dyUser, '_blank');
    return;
  }
  const card = e.target.closest('.card');
  if (!card) return;
  const i = S.list.findIndex((x) => x.id === card.dataset.id);
  if (i < 0) return;
  const it = S.list[i];
  if (it._dy) {   // 抖音线上作品：站内播放（播放地址在点赞/收藏时已随快照存下）
    openDyMarkPlay(i);
    return;
  }
  openPlay(i);
});

el.btnMore.onclick = async () => {
  // 排序拖拽中：这条会 renderGrid() 整屏重画，正在拖的那张卡被换掉 → 拖拽当场断。
  // 下导航条自己会用 appendCardsInPlace() 增量补页，不用这条。
  if (pinDragOn) return;
  // 语义搜画面：翻页走 /api/sem/search（同一个词从服务端候选池切片），不是关键词的列表接口
  if (S.mode === 'search' && S.searchMode === 'sem') { await loadSemMore(); return; }
  el.btnMore.dataset.busy = '1';
  el.btnMore.textContent = '加载中…';
  await loadList(false);
  renderGrid();
  el.btnMore.dataset.busy = '0';
  el.btnMore.textContent = '加载更多';
};

/* ── 滚动到底自动加载更多（不再需要点按钮；按钮保留当兜底） ── */
function watchMore(btn, act) {
  if (!btn) return;
  const io = new IntersectionObserver((es) => {
    for (const e of es) {
      // 按钮可见 + 容器没隐藏 + 不在加载中，才自动触发
      if (e.isIntersecting && btn.offsetParent !== null && btn.dataset.busy !== '1') act();
    }
  }, { rootMargin: '500px' });   // 提前 500px 预取，滚到就基本有了
  io.observe(btn);
}
let dywMoreIO = null;            // 抖音作品列表的「加载更多」每次渲染重建，旧 observer 要断开

watchMore(el.btnMore, () => {
  if (!el.more.hidden) el.btnMore.onclick();
});
watchMore(el.more2, () => {
  if (!el.more2.hidden && S.mode === 'authors') showAuthors(false);
});

/* ══════════════════════════════════════════════════════════
   播放页
   ══════════════════════════════════════════════════════════ */
/* 直接推一条历史（不进 replace 流程）：用于「进播放页」这种一步到位的导航。
   先推再让 showFeed 同步地址栏，否则 showFeed 会先把 hash 改成 #/v/id，
   等 openPlay 再 push 就没变化可推了（历史里就少了这一条）。 */
function pushRoute(h) {
  if (landing || routeFromHistory) return;
  // 上一条历史还没退完（关播放页的 back 在飞）：记下来，落地时再写，
  // 否则这条 push 会落在正要被退掉的那一条上
  if (NAVQ.pendBack) { NAVQ.want = h; return; }
  if (location.hash === h) return;
  // play:1 是给 closePlay 认的暗号：这条历史是「进播放页」推的，关播放页时要退掉它
  const key = pageKeyOf(h);
  history.pushState(stOf(key, h), '', h);
  lastPageKey = key;
}

function openPlay(i) {
  if (!S.list.length) return;
  hvHide();                 // 别让卡片上的悬浮预览跟播放页同时出声
  const wasPlaying = S.playing;   // 已经在播放页换视频 → 不再 push 历史（见下方注释）
  S.playList = null;          // 本地播放：清掉线上作品队列
  S.dyImg = 0;
  el.pImg.hidden = true;
  el.video.hidden = false;
  S.playing = true;
  el.viewPlay.hidden = false;
  if (S.mode === 'rec') setSeg('play');
  updateSeg();
  // 本地播放才对应一个地址（#/v/<id>）；线上作品仍停在列表页，不生成历史条目。
  // 已经在播放页时换视频（侧栏点作品 / 滚轮 / 连播）**不能 push**：否则每换一条就压一条
  // #/v/<id> 历史，Esc / 点 X 退一步只是回到上一个视频、要退好几次才出得去（2026-11-21 bug）。
  // showFeed 末尾的 syncHash('replace') 会就地改地址，历史始终只有「进播放」那一条。
  const it = S.list[Math.min(Math.max(i || 0, 0), S.list.length - 1)];
  if (!wasPlaying && it && it.id && !String(it.id).startsWith('dy_')) {
    pushRoute('#/v/' + encodeURIComponent(it.id));
  }
  showFeed(i);
}

/* 抖音作品列表 → 站内播放队列（作者页「抖音作品」和点赞/收藏里的抖音作品共用一份） */
function dywPlayList(items, base) {
  const b = base || {};
  return (items || []).map((x) => ({
    // 点赞/收藏里的标记 id 本来就带 dy_ 前缀（dy_<作品id>），别再拼一次
    id: String(x.id || '').startsWith('dy_') ? x.id : ('dy_' + x.id),
    name: x.desc || x.title || '',
    title: x.desc || x.title || '',
    author: b.author || S.author || '',
    nickname: b.nickname || x.nickname || '',
    avatar: b.avatar || x.avatar || '',
    sec_uid: b.sec_uid || x.sec_uid || '',
    mtime: x.at || x.mtime || 0,
    followed: !!b.followed,
    cover: x.cover || '',
    _rawCover: x.raw_cover || '',
    _ext: true,
    _src: x.src || '',
    _imgs: x.imgs || [],
    _digg: x.digg || 0,
    _url: x.url || '',
    _music: x.music || '',
    _musicTitle: x.music_title || '',
    // 本地点赞/收藏标记（存 dy_<作品id>）；_digged 才是抖音线上的点赞状态
    liked: !!(x.liked_local !== undefined ? x.liked_local : x.liked),
    fav: !!(x.faved || x.fav),
    _digged: !!x.digged,
    // 「已归档」（后端 /api/dy/posts 按作品 id 跟归档目录判过）—— 播放页按钮靠它
    // 变成「已归档」，以前不传这个，已经归档过的作品点开还是可点的「归档」按钮，
    // 点了只会被后端按 id 拒一次。
    archived: !!x.archived,
  }));
}

/* 抖音作品点开：直接在站内播（视频播视频，图文左右翻图），不再跳抖音详情页 */
function openDyPlay(i) {
  const st = S.dyw;
  if (!st || !(st.items || []).length) return;
  const base = Object.assign({ author: S.author }, S.list[0] || {});
  S.playList = dywPlayList(st.items, base);
  S.dyImg = 0;
  S.playing = true;
  el.viewPlay.hidden = false;
  updateSeg();                // 作者页打开的抖音作品：双列/单列切换不该亮
  showFeed(i);
  syncHash('replace');
}

/* 点赞/收藏里的抖音作品点开：**不发任何请求** —— 播放地址在点赞那一刻已经和快照一起
   存进库了（src / imgs / music，都是本地代理路径），这里直接拿整列抖音标记当播放队列。 */
function openDyMarkPlay(i) {
  const it = S.list[i];
  if (!it || !it._dy) return;
  const items = S.list.filter((x) => x._dy);
  const idx = Math.max(0, items.findIndex((x) => x.id === it.id));
  const cur = items[idx] || {};
  const hasSrc = !!cur.src || (cur.imgs || []).length > 0;
  if (!hasSrc) {          // 早期标记只存了展示快照，没存播放地址：直接开抖音原页
    toast('这条没存播放地址（早期标记），已打开抖音原页');
    window.open(cur.url || ('https://www.douyin.com/video/' + String(cur.id || '').replace(/^dy_/, '')), '_blank');
    return;
  }
  S.playList = dywPlayList(items, { author: cur.author, nickname: cur.nickname, sec_uid: cur.sec_uid });
  S.dyImg = 0;
  S.playing = true;
  el.viewPlay.hidden = false;
  updateSeg();
  showFeed(idx);
  syncHash('replace');
}

/* 收播放页的界面（不动历史）。抽出来是因为「关掉播放页接着跳别的页面」时
   要先收界面、再退历史、最后才跳 —— 三步不能揉在一起。 */
function hidePlayUI() {
  if (!S.playing) return;
  if (el.wallSheetMask && !el.wallSheetMask.hidden) wallSheetClose();
  try { trClose(); } catch (e) {}
  S.playing = false;
  // 侧栏是 body 下的独立层、不随播放页一起隐藏 —— 关播放页（点 X / Esc / 退出）
  // 必须显式收起它，否则会留一块面板挂在列表页上、播放区也一直缩着（2026-11-21 bug）。
  // 换视频走 showFeed、不经过这里，所以不会影响「换视频保持侧栏」。
  try { closeAuthorDrawer(); } catch (e) {}
  flushProgress(true);
  el.viewPlay.hidden = true;
  if (S.mode === 'rec') setSeg('grid');
  updateSeg();
  try { el.video.pause(); } catch (e) {}
  stopImgTimer();
  stopAudio();
  S.playList = null;
  S.wallPlay = false;
  S.wallEntry = '';
  S.wallEntryPin = '';
  playTrimPaint();
  S.dyImg = 0;
  S.openSegIdx = 0;
  el.pImg.hidden = true;
  el.video.hidden = false;
  S.cleaned = false;
  el.viewPlay.classList.remove('cleaned');
  dmResetAll();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  // 从大屏点进满屏播放页：退回时把格子重新铺出来并恢复播放（进播放页时已 wallStopAll）
  if (S.page === 'wall' && S.mode === 'wall') {
    renderWall();
    return;
  }
  // 关掉播放页后顺手刷新一下当前网格（收藏/进度可能变了）
  if (S.page === 'grid') {
    // 在播放页里取消了点赞/收藏：回到列表就不该再留着那条
    const mk = S.mode === 'liked' || S.mode === 'fav' ? S.mode
      : (S.mode === 'me' && (S.meTab === 'liked' || S.meTab === 'fav') ? S.meTab : '');
    if (mk) {
      S.list = S.list.filter((x) => x[mk] !== false);
      if (S.list.length < S.total) S.total = S.list.length;
      refreshMeData();        // 页签上的本地/抖音两笔数跟着变（内部会重画）
    } else if (S.mode !== 'history') {
      renderGrid();
    }
    loadStats();
  }
}

/* 关播放页：进播放页时 push 过一条 #/v/id，正常关闭就把它**退掉**（不是改写）。
   用 replace 改写那条会留下「两条一模一样的地址」——后退时 hash 没变、
   onHistoryNav 直接 return，看着像没反应，要连按好几次（2026-11-20 反馈）。
   skipBack：调用方自己接着跳（走 settleBack），这里只收界面、完全不碰历史。 */
function closePlay(skipBack) {
  if (!S.playing) return;
  hidePlayUI();
  if (skipBack) return;
  if (routeFromHistory) return;    // 已经是「按后退」进来的，地址栏由浏览器管
  if (history.state && history.state.play) goBack();
  else syncHash('replace');
}

/* 从播放页跳到别的页面（点侧栏/logo/作者卡/播放页内搜索）。
   先退掉「进播放页」那条历史，等 pop 落地后再跳 —— 这样新页面是 push 出来的
   新条目，绝不会和上一条撞成两个一样的地址。
   （以前用 replace 顶掉那条：#/author/x 的视频里再点同一个作者 → 两条 #/author/x；
     推荐页视频点侧栏「推荐」→ 两条 #/rec。） */
function settleBack(fn) {
  if (S.playing) hidePlayUI();
  // 已经有一条回退在飞（比如刚按 Esc 关掉播放页就点侧栏）：别再 back 一次，排进队列等落地
  if (NAVQ.pendBack) { NAVQ.after.push(fn); return; }
  if (!routeFromHistory && history.state && history.state.play) { goBack(fn); return; }
  fn();
}

/* ───────────── 图文作品：时间线 + 分段进度条 + 统一背景音乐 ───────────── */
/* 节奏规则**只有一套**，和 merger.py（合成视频）完全相同 —— 那边是按抖音线上
   Chrome 实测行为还原的，所以播放页必须照着它走，否则同一条作品「下载来的 mp4」
   和「站内播放」会两个节奏：
     一轮 = 一首背景音乐（M = 音乐时长）
     多段：每段展示 = 本段槽位 + 50ms 间隔 → 横向滑动 250ms 切下一条；
           末段回第一段是**瞬间切**，少 200ms；Σ(槽位+50) − 200 = M。
           视频段槽位 = 视频自身时长；图片段槽位 = (M − Σ视频槽位 + 200) / 图数 − 50
           （全是视频时才退回实测默认槽位 3100ms）。
     单段视频：周期固定 5.506s —— 视频从头播 → 播完 298ms 淡出露封面 → 定格 →
           下个周期开头 394ms 淡入、再从头播（merger build_segment 同款）；
           有 bgm 时整条铺满音乐（成品总长 = max(音乐, 周期)，33s 音乐配 1.8s
           视频段就是 33s，视频在 0 / 5.506 / 11.012 … 各播一遍）。
     单段图片：静止铺满整首音乐（合成视频也是静止铺满，不再 5.5s 循环）。
   两条硬规矩（都是原版行为）：
   1) 图文里夹的视频片段**一律静音** —— 整条作品只有一条统一背景音乐，
      片段自己的音轨不出声，也不许把音乐顶掉；
   2) 进度条是**分段**的：每张图/每段视频各占一段，段间留缝，段内单独走红条。 */
const IMG_SLOT = 3100;    // 图片项槽位
const IMG_SLIDE = 250;    // 横向切换过渡
const IMG_HOLD = 50;      // 本段播完到开始切之间的间隔
const IMG_WRAP = 200;     // 末段回第一段：瞬间切，少 200ms
const IMG_SOLO = 5506;    // 单段一轮（对齐 CSS @keyframes imgPulse）
const IMG_TAIL = 2557;    // 单段播完后的「淡出 + 定格 + 淡入」

let imgTL = null;        // 图文时间线：{imgs, i, t, playing, raf, last}

/* 后端给的是对象数组 [{kind,src,cover,dur}]；兼容纯字符串的老数据，统一成对象 */
function normImgs(it) {
  const raw = (it && it._imgs) || [];
  if (!raw.length) {
    // 本地图文作品（归档下来的原图 + 视频段 + 背景音乐）：素材清单由后端 album 给，
    // 全部素材都挂在这一条作品下面，在同**一个播放页**里轮播，不单独占播放页。
    const al = it && it.album;
    if (al && (al.files || []).length) {
      const out = al.files.map((x, i) => ({
        url: '/media/' + encodeURIComponent(it.id) + '?n=' + i,
        video: x.k === 'video',
        dur: 0,
        cover: '',
      }));
      it._imgs = out;
      it._music = al.bgm ? ('/media/' + encodeURIComponent(it.id) + '?n=bgm') : '';
      return out;
    }
    return [];
  }
  const out = raw.map((x) => {
    if (x && typeof x === 'object' && x.url) return x;      // 已经归一过
    if (typeof x === 'string') return { url: x, video: false, dur: 0, cover: '' };
    return {
      url: (x && (x.src || x.url)) || '',
      video: !!(x && x.kind === 'video'),
      dur: (x && x.dur) || 0,
      cover: (x && x.cover) || '',
    };
  }).filter((x) => x.url);
  it._imgs = out;                                          // 就地缓存（dur 会被回写）
  return out;
}

/* 本地图文的节奏：**和合成视频（merger.py）同一套算法**，那边就是按抖音线上
   实测行为还原的。规则只写这一处：
     M = 背景音乐时长；一轮 = 一首音乐，即 Σ(槽位+50) − 200(末段瞬间回跳) = M
     视频段槽位固定用视频自身时长；图片段槽位把剩下的时间均分
     只有一张图 → 铺满整首音乐；全是视频 → 不动（音乐自己循环）
   clamp 1200~8000ms 跟合成那边一模一样（图特别多 / 音乐特别长时两边同时被夹住，
   不会出现「播放页每张 9s、成品每张 8s」这种对不上的情况）*/
function paceAlbum(it) {
  const a = el.pAudio;
  const imgs = (it && it._imgs) || [];
  const n = imgs.length;
  if (!n) return;
  const M = (a && isFinite(a.duration) && a.duration > 0) ? a.duration * 1000 : 0;
  if (!M) return;
  if (n === 1) {
    // 单张图：和合成视频一样静止铺满整首（不再按 5.5s 脉冲循环）
    if (!imgs[0].video) imgs[0].dur = Math.max(1000, Math.round(M));
    return;
  }
  const nImg = imgs.filter((x) => !x.video).length;
  if (!nImg) return;
  const per = Math.round(Math.max(1200, Math.min(8000,
    (M - vidSpanOf(imgs) + IMG_WRAP) / nImg - IMG_HOLD)));
  imgs.forEach((x) => { if (!x.video) x.dur = per; });
}

/* 视频段在时间线上总共占多久（自身时长 + 50ms 间隔；时长还没拿到按默认槽位算，
   这样后面算出来的图片槽位和它实际占的时间仍然自洽） */
function vidSpanOf(imgs) {
  return imgs.reduce((s, x) =>
    s + (x.video ? ((x.dur > 0 ? x.dur : IMG_SLOT) + IMG_HOLD) : 0), 0);
}

/* 图文作品此刻的背景音乐时长（ms），没有就 0 */
function soloMusicMs() {
  const a = el.pAudio;
  return (a && a.dataset.src && isFinite(a.duration) && a.duration > 0)
    ? Math.round(a.duration * 1000) : 0;
}

/* 本项在时间线上占多久 */
function imgDurOf(x, n) {
  const dur = (x && x.dur) || 0;
  if (n === 1) {
    if (x.video) {
      // 直接切模式：单段视频硬循环 —— 视频播完立刻从头再来（没有淡出/定格/淡入的尾巴），
      // 一直循环到这一轮结束。一轮长度 = max(视频时长, 音乐时长)；没音乐就按视频自身时长收轮。
      if (S.imgCut) {
        const d = dur > 0 ? dur : IMG_SLOT;
        const M = soloMusicMs();
        return Math.max(d, M);
      }
      // 单段视频：合成 build_segment 的节奏 —— 周期固定 5.506s、一轮里视频从头再放；
      // 有 bgm 时整条铺满音乐（成品总长 = max(音乐, 周期)，33s 音乐配 1.8s 视频段 = 33s）
      const base = Math.max(IMG_SOLO, dur > 0 ? dur + IMG_TAIL : IMG_SOLO);
      const M = soloMusicMs();
      return M > base ? M : base;
    }
    // 单图：铺满整首（没音乐时退回 5506ms 脉冲）
    return dur > 0 ? dur : IMG_SOLO;
  }
  return (dur > 0 ? dur : IMG_SLOT) + IMG_HOLD;
}

/* 单段视频的「合成同款」节奏（merger.build_segment）：
   周期 5.506s —— 视频从头播 → 播完 298ms 淡出露封面 → 定格 → 下个周期开头 394ms
   淡入、再从头播。视频短于周期就在周期边界重播，长于周期就播完一轮再重来。
   淡入淡出用 JS 直接摆 opacity：和音乐时钟同一把尺子，不会像 CSS 动画那样错拍。 */
function syncSoloVideo(prevT, nowT) {
  const tl = imgTL;
  const v = imgVideoAt(0);
  if (!v) return;
  const dur = tl.imgs[0].dur || (v.duration ? v.duration * 1000 : 0);
  // 直接切模式：单段视频硬循环 —— 视频播完（到自身时长）立刻切回开头重播，
  // 没有淡出 → 露封面 → 定格 → 淡入这套过渡；每帧把透明度钉在 1。
  // 周期直接用视频自身时长（不是 5.506s 那套 IMG_SOLO/IMG_TAIL 算法）。
  if (S.imgCut) {
    v.style.opacity = '1';
    const cycle = Math.max(200, dur || ((v.duration && v.duration * 1000) || IMG_SOLO));
    const passed = Math.floor(nowT / cycle) !== Math.floor(prevT / cycle);
    if (passed || v.ended) {
      try { v.currentTime = 0; } catch (e) {}
      if (tl.playing) v.play().catch(() => {});
    }
    return;
  }
  // 重播周期只看视频自身：视频（+尾巴）不满 5.506s → 固定 5.506s 一轮；
  // 超过就按「视频时长 + 尾巴」播完再重来。绝不能使用 imgSlotMs(0)：
  // 它还可能包含整首背景音乐的时长，会让 3s 视频播完后一直定格到 34s 音乐结束。
  const cycle = Math.max(IMG_SOLO, dur > 0 ? dur + IMG_TAIL : IMG_SOLO);
  const played = Math.min(dur || cycle, cycle);
  const FO = Math.min(298, Math.max(1, cycle - played));
  const FI = Math.min(394, played * 0.6);
  if (Math.floor(nowT / cycle) !== Math.floor(prevT / cycle)) {   // 跨周期 → 从头播
    try { v.currentTime = 0; } catch (e) {}
    if (tl.playing) v.play().catch(() => {});
  }
  const c = nowT % cycle;
  let op = 1;
  if (FI > 0 && c < FI) op = c / FI;                     // 淡入（叠在封面上）
  else if (c > played) {
    op = c <= played + FO ? Math.max(0, 1 - (c - played) / FO) : 0;  // 淡出 → 封面定格
  }
  v.style.opacity = op.toFixed(3);
}

/* 正在放的这一段实际走到多长才算完（末段回跳要提前 200ms）*/
function imgSlotMs(k) {
  const n = imgTL ? imgTL.imgs.length : 0;
  const d = imgDurOf(imgTL.imgs[k], n);
  return (n > 1 && k === n - 1) ? Math.max(400, d - IMG_WRAP) : d;
}

function imgTotalMs() {
  if (!imgTL) return 0;
  const n = imgTL.imgs.length;
  let t = 0;
  for (let k = 0; k < n; k++) t += imgDurOf(imgTL.imgs[k], n);
  return n > 1 ? Math.max(1, t - IMG_WRAP) : t;
}

/* 分段进度条：每一项一段，段数变了就重搭一次 DOM */
function buildSegs(n) {
  if (!el.pSegs) return;
  el.pSegs.innerHTML = new Array(n).fill('<i><b></b></i>').join('');
}

function imgVideoAt(k) {
  return el.pImgTrack.querySelector(`.p-img-item[data-k="${k}"] video`);
}

function stopImgTimer() {
  if (imgTL) { cancelAnimationFrame(imgTL.raf); imgTL = null; }
  el.pImg.classList.remove('paused');
}

/* 进度条：图文走**分段**那条（每项一段、段间留缝），视频作品还是整条连续 */
function paintImgBar() {
  const tl = imgTL;
  if (!tl || !tl.imgs.length) return;
  const n = tl.imgs.length;
  const total = imgTotalMs();
  let before = 0;
  for (let k = 0; k < tl.i; k++) before += imgDurOf(tl.imgs[k], n);
  const pos = Math.min(total, before + Math.min(Math.max(tl.t, 0), imgSlotMs(tl.i)));
  const pc = total ? Math.min(100, (pos / total) * 100) : 0;

  // 每一项自己那一格：放过的填满，正在放的按项内进度，没到的是灰底
  if (el.pSegs && !el.pSegs.hidden) {
    if (el.pSegs.children.length !== n) buildSegs(n);
    for (let k = 0; k < n; k++) {
      const d = Math.max(1, imgDurOf(tl.imgs[k], n));
      const f = k < tl.i ? 100 : k > tl.i ? 0 : Math.min(100, (tl.t / d) * 100);
      el.pSegs.children[k].firstChild.style.width = f.toFixed(2) + '%';
    }
  }
  el.fill.style.width = pc + '%';
  el.dot.style.left = pc + '%';
  el.buf.style.width = '100%';                    // 图文已经全下来了，缓冲条整条是灰的
  el.tCur.textContent = clock(pos / 1000);
  el.tDur.textContent = clock(total / 1000);
}

function goImg(k, instant, noAudio) {
  const tl = imgTL;
  if (!tl || !tl.imgs.length) return;
  const n = tl.imgs.length;
  k = Math.max(0, Math.min(k | 0, n - 1));
  const track = el.pImgTrack;
  // 多段之间切换：直接切模式（S.imgCut）一律无过渡瞬切（硬切下一段）；
  // 否则走现在的过渡算法：250ms 横向滑动（cubic-bezier(.33,1,.68,1)）。
  // （单段视频的循环在 syncSoloVideo 里另有一套：直接切=硬循环，见那里）
  const cut = !!instant || !!S.imgCut;
  track.style.transition = cut ? 'none'
    : `transform ${IMG_SLIDE}ms cubic-bezier(.33,1,.68,1)`;
  track.style.transform = `translateX(${-k * 100}%)`;
  // 视频片段：轮到它就播、离开就停；**一律静音**（整条作品只有一条统一背景音乐），
  // 所以这里不需要也不允许去动背景音乐，音乐从头到尾自己循环。
  track.querySelectorAll('.p-img-item video').forEach((v) => {
    v.muted = tl.muteSeg !== false;
    if (!v.muted) v.volume = S.muted ? 0 : Math.min(1, S.volume);
    const idx = Number(v.parentElement.dataset.k);
    if (idx === k) {
      // 每一轮都从片段开头走一遍（合成视频也是这样，一轮 = 一首音乐，片段不会接着上次）；
      // 单段作品回环时 k === tl.i，也要把视频拨回 0
      if (k !== tl.i || n === 1) { try { v.currentTime = 0; } catch (e) {} }
      if (tl.playing) {
        const pr = v.play();
        // 带声音的片段（只有本地无 bgm 的老图文才会出声）会被自动播放策略拦下 →
        // 退回静音先放起来，画面和节奏不能卡住
        if (pr && pr.catch) pr.catch(() => { v.muted = true; v.play().catch(() => {}); });
      }
    } else { try { v.pause(); } catch (e) {} }
  });
  tl.i = k;
  tl.t = 0;
  tl.mt = 0;          // 音乐位置基准跟着复位：否则 seek 完第一帧会被当成「一轮绕回来了」
  // 手动切（上一张/下一张/进作品）要把音乐一起挪到这一项的开头；
  // 时间线自己被音乐推着走的时候（noAudio）不能回头去 seek，否则音乐会被拽回去
  if (!noAudio) {
    tl.hold = performance.now() + 400;      // seek 落地前别让音乐把画面拉回原位
    seekAudioTo(imgStartMs(k));
  }
  S.dyImg = k;
  el.pImgIdx.textContent = n > 1 ? `${k + 1} / ${n}` : '';
  el.pImgPrev.hidden = n < 2;
  el.pImgNext.hidden = n < 2;
  resumeAudio();
  paintImgBar();
}

/* 时间线位置 → (第几项, 项内偏移)。切点按真实时长算，进度条按「段」画 */
function imgAt(pos) {
  const tl = imgTL;
  const n = tl.imgs.length;
  let acc = 0;
  for (let k = 0; k < n; k++) {
    const d = imgSlotMs(k);
    if (k === n - 1 || pos < acc + d) {
      return { k, t: Math.max(0, Math.min(d, pos - acc)) };
    }
    acc += d;
  }
  return { k: n - 1, t: 0 };
}

/* 第 k 项从时间线的哪个位置开始 */
function imgStartMs(k) {
  const tl = imgTL;
  if (!tl) return 0;
  let acc = 0;
  for (let j = 0; j < k; j++) acc += imgSlotMs(j);
  return acc;
}

/* 把背景音乐对齐到时间线的某个位置。一轮 = 一首音乐，两边本来就是同一把尺子；
   周期对不上（图数/音乐长度被 clamp 过）就不硬对 —— 和合成成品一样各走各的。
   🔴 判据必须和 imgTick 里的「音乐当时钟」完全一致（都要求 |时间线总长 − 音乐时长| ≤ 400ms）：
   以前 imgTick 用 1500ms、这里用 400ms —— 被 clamp 后两者差 ~1.4s 的作品（图像太多/音乐太长）
   会被当成「音乐当时钟」，但手动切段时 seekAudioTo 又因为 >400 拒绝移动音乐，
   400ms 后音乐位置把画面拽回原来那段 → 点左右键乱跳/切不动（2026-12-28 用户报）。 */
const IMG_FIT_TOL = 400;      // 时间线总长与音乐时长相差不超过它，才让音乐当时钟（ms）

function imgFitsMusic() {
  const tl = imgTL;
  if (!tl || !tl.fitMusic) return false;
  const a = el.pAudio;
  const M = (a && a.dataset.src && isFinite(a.duration) && a.duration > 0)
    ? a.duration * 1000 : 0;
  return !!M && Math.abs(imgTotalMs() - M) <= IMG_FIT_TOL;
}

function seekAudioTo(ms) {
  const a = el.pAudio;
  if (!a || !a.dataset.src || !isFinite(a.duration) || a.duration <= 0) return;
  if (!imgFitsMusic()) return;
  const t = Math.max(0, Math.min(ms, a.duration * 1000 - 20)) / 1000;
  if (Math.abs(a.currentTime - t) > 0.15) { try { a.currentTime = t; } catch (e) {} }
}

function imgTick(now) {
  const tl = imgTL;
  if (!tl) return;
  const dt = tl.last ? Math.min(120, now - tl.last) : 0;
  tl.last = now;
  const n = tl.imgs.length;
  const prevT = tl.t;
  if (tl.playing && !document.hidden) {
    const a = el.pAudio;
    const M = (a && a.dataset.src && isFinite(a.duration) && a.duration > 0)
      ? a.duration * 1000 : 0;
    const total = imgTotalMs();
    // 有背景音乐、而且「音乐和整条时间线是同一把尺子」时，**音乐播到哪时间线就在哪**：
    // rAF 只是渲染节拍，掉几帧 / 切后台回来 / 机器卡一下都不会像纯累加那样越走越偏。
    // 判据必须是**长度相当**（|total−M| 很小）。以前写的是 `total − M < 50`，
    // 这个条件对「音乐比时间线长」也成立 —— 全是视频段的图文（3 段共 7.7s、音乐 26s）
    // 就被当成「音乐能盖住时间线」，每帧按音乐位置映射回去，一按左右键立刻被拽回末段，
    // 表现为「小视频切不动、图正常」（纯图的时间线本来就是按音乐铺的，所以没事）。
    // 🔴 阈值必须和 seekAudioTo 一致（IMG_FIT_TOL=400ms）：被 clamp 过的作品（图像太多 /
    //    音乐太长，总长最多 8s 一张）总长和音乐能差到 ~1.4s，用 1500 会把它们误判成
    //    「音乐当时钟」，而手动切段时 seekAudioTo 又因 >400 不挪音乐 → 400ms 后被音乐拽回原段，
    //    表现为点左右键乱跳、无法控制（2026-12-28 用户报）。
    if (imgFitsMusic() && !a.paused && a.readyState >= 2) {
      // 刚手动切过：音乐 seek 还没落地，这一瞬间 a.currentTime 还是旧位置，
      // 照它映射会把画面弹回上一段。等 400ms（够 seek 完成）再交回音乐当钟。
      if (tl.hold && now < tl.hold) { /* 让画面停在用户点的那一段 */ }
      else {
        const mt = a.currentTime * 1000;
        // 🔴 本地图文的音乐是 **loop** 的（一轮 = 一首音乐），永远不会 ended ——
        //    只能靠「从尾部绕回开头」判定这一轮走完了。以前这里只做位置映射，
        //    音乐一绕回 0 画面就跟着回第一张，连播永远接不上。
        const wrapped = tl.mt > 0 && (tl.mt - mt) > 800 && mt < 1000;
        tl.mt = mt;
        if (wrapped) {
          const mine = tl;
          nextOrReplay(() => { if (imgTL === mine) goImg(0, true, true); });
          if (imgTL !== mine) return;        // 换条了，rAF 归新条目
        } else {
          const at = imgAt(Math.min(total - 1, mt));
          if (at.k !== tl.i) goImg(at.k, at.k === 0, true);   // 回第一项是瞬间切
          tl.t = at.t;
        }
      }
    } else {
      // 没有背景音乐（本地老归档）或音乐被浏览器拦了：只能按 rAF 累加走
      const x = tl.imgs[tl.i] || {};
      // 单段视频走 syncSoloVideo 的周期节奏，不用视频位置来校正时间线
      if (x.video && n > 1) {
        const v = imgVideoAt(tl.i);
        // 只在「真的在播」时按真实播放位置校正；播完后 currentTime 钉在末尾，
        // 再校正会把 tl.t 拉回去，尾巴永远走不完。
        if (v && v.duration && !v.ended && !v.paused) {
          // 时长只在还没拿到时补一次；之后不再改 —— 改了就动了槽位，
          // 「一轮 = 一首音乐」的账就不平了
          if (v.duration * 1000 > 800 && !x.dur) {
            x.dur = v.duration * 1000;
            paceAlbum(curItem());
          }
          const real = v.currentTime * 1000;
          if (Math.abs(real - tl.t) > 400) tl.t = real;
        }
      }
      tl.t += dt;
      if (tl.t >= imgSlotMs(tl.i) - 1) {
        if (tl.i >= n - 1) {
          // 走完一轮 = 这条播完了：连播开着就下一条，否则回第一段重来。
          // 🔴 以前这里写死 goImg(0) → 图文（没有 <video> 的 ended）连播永远接不上。
          const mine = tl;
          nextOrReplay(() => { if (imgTL === mine) goImg(0, true, true); });
          if (imgTL !== mine) return;   // showFeed 已经换条：别再碰旧 tl，rAF 归新条目
        } else goImg(tl.i + 1, false, true);              // 其余：横向滑 250ms
      }
    }
  }
  if (n === 1 && (tl.imgs[0] || {}).video) syncSoloVideo(prevT, tl.t);
  paintImgBar();
  tl.raf = requestAnimationFrame(imgTick);
}

function startImgAuto() {
  if (!imgTL) return;
  imgTL.playing = true;
  imgTL.last = 0;
  el.pImg.classList.remove('paused');
  if (!imgTL.raf) imgTL.raf = requestAnimationFrame(imgTick);
}

/* 点/拖分段进度条：段是等宽的，横向位置直接换算成「第几段 + 段内百分比」 */
function imgSeekPc(pc) {
  const tl = imgTL;
  if (!tl || !tl.imgs.length) return;
  const n = tl.imgs.length;
  const rel = Math.max(0, Math.min(0.9999, pc)) * n;
  const k = Math.min(n - 1, Math.floor(rel));
  const frac = rel - k;
  if (k !== tl.i) goImg(k, true, true);
  tl.t = Math.min(imgSlotMs(k) - 1, frac * imgSlotMs(k));
  tl.mt = 0;
  const v = imgVideoAt(k);
  if (v && v.duration) { try { v.currentTime = tl.t / 1000; } catch (e) {} }
  seekAudioTo(imgStartMs(k) + tl.t);
  paintImgBar();
}

function renderDyImg(reset) {
  const it = curItem();
  const imgs = normImgs(it);
  stopImgTimer();
  if (!imgs.length) {
    el.pImg.hidden = true;
    el.pImgTrack.innerHTML = '';
    el.pImgTrack.dataset.for = '';
    el.pTrack.classList.remove('segs');
    if (el.pSegs) el.pSegs.hidden = true;
    return;
  }
  const key = it.id || '';
  const old = el.pImgTrack.querySelectorAll('.p-img-item');
  // 素材顺序被调整过（moApplyAlbum 打了 _imgReset）：数量没变也得重建 DOM
  const resetByOrd = !!it._imgReset;
  if (resetByOrd) it._imgReset = false;
  if (reset || resetByOrd || el.pImgTrack.dataset.for !== key || old.length !== imgs.length) {
    el.pImgTrack.dataset.for = key;
    el.pImgTrack.innerHTML = imgs.map((x, i) =>
      // 单张图：线上作品走 5.5s 脉冲；本地归档跟合成视频一样，静止铺满整首（still）
      `<div class="p-img-item${imgs.length === 1 && !x.video ? ' single' : ''}` +
      `${imgs.length === 1 && !x.video && it.album ? ' still' : ''}" data-k="${i}">` +
      (x.video
        // 片段一律 muted：原版图文只有一条统一背景音乐，片段音轨不出声；
        // 也不加 loop —— 由时间线在「视频时长 + 50ms」时切走。
        // 单段视频下面垫一张封面（首帧）：淡出时露出来，跟合成 build_segment 的底图一致
        ? (imgs.length === 1 ? '<img class="p-img-under" alt="">' : '') +
          `<video src="${esc(x.url)}" playsinline muted preload="auto"` +
          `${x.cover ? ` poster="${esc(x.cover)}"` : ''} data-i="${i}"></video>`
        : `<img src="${esc(x.url)}" alt="" data-i="${i}" loading="eager">`) +
      `</div>`).join('');
    // 视频片段的真实时长回写进时间线：图片每张的停留时间是拿它反算的（一轮 = 一首音乐），
    // 所以拿到时长后要重排一次
    el.pImgTrack.querySelectorAll('video').forEach((v) => {
      const idx = Number(v.parentElement.dataset.k);
      v.muted = !(it && it.album && !(it.album.bgm || ''));
      v.addEventListener('loadedmetadata', () => {
        if (v.duration && imgs[idx]) imgs[idx].dur = v.duration * 1000;
        paceAlbum(it);
        paintImgBar();
      });
      // 单段视频的「封面定格」底层：抓首帧垫在下面，淡出时露出来（build_segment 同款）
      if (imgs.length === 1) {
        v.addEventListener('loadeddata', () => {
          const under = v.parentElement.querySelector('.p-img-under');
          if (!under || under.getAttribute('src') || !v.videoWidth) return;
          try {
            const cv = document.createElement('canvas');
            cv.width = v.videoWidth;
            cv.height = v.videoHeight;
            cv.getContext('2d').drawImage(v, 0, 0);
            under.src = cv.toDataURL('image/jpeg', 0.82);
          } catch (e) {}
        }, { once: true });
      }
    });
    // 图文素材也会过期（图床链接同样带签名）：加载失败时重签一次并接着放，
    // 新地址后端已写回快照，下次点开不用再刷。保留当前是第几张。
    el.pImgTrack.querySelectorAll('img,video').forEach((m) => {
      m.addEventListener('error', () => {
        const cur = curItem();
        // 只有线上作品（直链会过期）才需要重签；本地图文的素材在磁盘上，重签没意义
        if (!cur || !cur._ext || cur._resyncing) return;
        const keep = imgTL ? imgTL.i : 0;
        resyncMedia(cur).then((ok) => {
          if (!ok) return;
          renderDyImg(true);
          if (keep) setTimeout(() => { try { goImg(keep, true, true); } catch (e) {} }, 60);
        });
      });
    });
  }
  el.pImg.hidden = false;
  // fitMusic：时间线是不是「按音乐时长铺出来的」（paceAlbum 干的事）。
  // 只有含图片素材的图文才会被铺进音乐里；**全是视频段**的图文时间线由视频自身
  // 时长决定，跟音乐长度无关 —— 这种情况不能拿音乐当钟走（见 imgTick）。
  imgTL = { imgs, i: 0, t: 0, playing: true, raf: 0, last: 0,
            fitMusic: imgs.some((x) => !x.video) };
  // 片段一律静音的前提是「整条作品有一条统一背景音乐」。本地老图文归档里
  // 可能只有视频段、没有 bgm，这时候就得让片段自己出声，否则播出来是哑的。
  imgTL.muteSeg = !(it && it.album && !(it.album.bgm || ''));
  // 素材顺序刚改过时（或换到同一条重建），每项 dur 都是 0；音乐时长其实早就知道了，
  // 立刻按「一轮 = 一首音乐」重算一次图片节奏 —— 否则纯图片图文（没有视频 metadata 事件）
  // 会一直按默认 3.15s/张走，节奏全错（2026-12-28）。
  paceAlbum(it);
  // 分段进度条：有几项就有几段，段间留缝（跟原版一样）
  el.pTrack.classList.add('segs');
  if (el.pSegs) { el.pSegs.hidden = false; buildSegs(imgs.length); }
  goImg(0, true);
  imgTL.raf = requestAnimationFrame(imgTick);
  paintImgBar();
  el.pBar.hidden = false;      // 图文也有进度条
}

/* 图文作品的声音：抖音给它单独一条 music，不播就是哑巴图。
   这条音乐**从头放到尾**，跟图片/视频片段怎么轮播无关（片段是静音的），
   只有用户点暂停或者关掉播放页才停。 */
function syncAudio(it) {
  // 线上图文用它自己的 music 地址；本地图文用归档下来的 `_bgm.mp3`（/media/<id>?n=bgm）
  const src = (it && it._music) || '';
  const a = el.pAudio;
  if (!src) {
    a.pause();
    a.removeAttribute('src');
    a.dataset.src = '';
    return;
  }
  if (a.dataset.src !== src) {
    a.dataset.src = src;
    a.src = src;
    try { a.load(); } catch (e) {}
    // 音乐时长拿到后重排图片节奏：一轮 = 一首音乐（图片每张 = 剩下的时间均分）
    if (it.album) {
      const onMeta = () => { paceAlbum(it); paintImgBar(); };
      a.addEventListener('loadedmetadata', onMeta, { once: true });
    }
  }
  // 本地图文：一轮就是一首音乐，所以音乐也要循环 —— 画面回第一张、音乐回到 0，
  // 两边同一个周期，永远不会越走越偏（合成视频也是双向 -stream_loop -1）
  a.loop = !!(it && it.album);
  a.volume = S.muted ? 0 : Math.min(1, S.volume);
  resumeAudio();
}

function pauseAudio() {
  const a = el.pAudio;
  if (a.dataset.src) { try { a.pause(); } catch (e) {} }
}

function resumeAudio() {
  const a = el.pAudio;
  if (!a.dataset.src) return;
  if (imgTL && !imgTL.playing) return;   // 用户点了暂停才停，轮到视频片段也照放
  a.volume = S.muted ? 0 : Math.min(1, S.volume);
  a.play().catch(() => {});
}

function stopAudio() {
  const a = el.pAudio;
  a.pause();
  a.removeAttribute('src');
  a.dataset.src = '';
}

function showFeed(i, dir) {
  const list = playListNow();   // 侧栏开着时 = 单作者的 adList（侧栏顺序）
  if (!list.length) return;
  try { if (TR.modalOpen) trClose(); } catch (e) {}
  // 不是滑动翻页（滚轮/连播/直接打开）时，文案和按钮直接归位，别留着上一次的位移
  if (!dir) moveLayers(0, 0);
  const ni = Math.min(Math.max(i, 0), list.length - 1);
  // 侧栏播放只改 adIdx；上层的 S.idx 保持在打开侧栏前的那条，绝不跟着动
  if (adNavOn) adIdx = ni; else S.idx = ni;
  const it = list[ni];
  const ext = !!it._ext;
  const openSeg = S.openSegIdx || 0;   // 从大屏「单独视频段」点进来：图文时间线直接落到这一段
  S.openSegIdx = 0;
  const imgs = normImgs(it);
  const isImg = imgs.length > 0;
  // 图文作品才显示「切换方式」开关（视频作品用不到）
  if (el.pImgCut) {
    el.pImgCut.hidden = !isImg;
    if (isImg) syncImgCutBtn();
  }
  const poster = ext ? (it.cover || '') : '/thumb/' + it.id;

  flushProgress(true);

  if (isImg) {
    // 图文：不用 <video>，改用图片/视频片段组成的时间线（进度条照常显示）
    try { el.video.pause(); } catch (e) {}
    el.video.removeAttribute('src');
    el.video.load();
    el.video.hidden = true;
    S.dyImg = 0;
    syncAudio(it);          // 先把背景音乐挂上，goImg 里才好决定要不要播
    renderDyImg();
    if (openSeg > 0 && imgTL && openSeg < imgTL.imgs.length) {
      try { goImg(openSeg, true); } catch (e) {}
    }
  } else {
    stopImgTimer();
    stopAudio();
    el.pTrack.classList.remove('segs');       // 视频作品：进度条还是整条连续
    if (el.pSegs) el.pSegs.hidden = true;
    el.video.hidden = false;
    el.pImg.hidden = true;
    el.video.src = ext ? (it._src || '')
      : (it._localRes ? ('/variant/' + encodeURIComponent(String(it.id)) + '/' + encodeURIComponent(it._localRes) + '.mp4')
        : '/media/' + it.id);
    el.video.poster = poster;
    el.video.load();
  }
  el.video.volume = S.volume;
  el.video.muted = S.muted;
  el.video.playbackRate = S.rate;
  el.viewPlay.style.setProperty('--cover', poster ? `url("${poster}")` : 'none');
  el.pBar.hidden = false;

  el.ava.src = avaURL(it);
  // 头像那颗钮点进作者主页 —— 把号写进 DOM，中键/Ctrl 点击才推得出地址
  el.pAuthor.dataset.author = (it && it.author) || '';
  el.pNick.textContent = showName(it);
  // 昵称同样能点：直接进作者主页（点它附近中键 / Ctrl 也推得出地址）
  if (el.pNick) el.pNick.dataset.author = (it && it.author) || '';
  el.pDate.textContent = dayOf(itime(it));
  el.pTitle.innerHTML = titleHTML(ext ? (it.name || '') : titleOf(it));

  // 文案展开：超过 3 行被截断才出现「展开」；换条一律复位成收起
  el.pTitle.classList.remove('open');
  el.pMore.textContent = '展开';
  el.pMore.classList.toggle('show', el.pTitle.scrollHeight > el.pTitle.clientHeight + 1);
  // 文件名：本地作品在文案下面一行小字（默认单行省略，悬停看全名，点一下复制**完整路径**）；
  // 抖音线上作品没有本地文件，不显示
  const fn = ext ? '' : (it.name || '');
  const fpath = ext ? '' : (it.path || '');
  // 文件大小放在路径前面，同一行小字；分隔符归在 size 里，没路径时不留尾巴
  const fsize = ext ? '' : fmtBytes(it.size);
  el.pFpath.textContent = fn;
  el.pFname.dataset.path = fpath;
  el.pFname.title = (fpath || fn) + (fsize ? `\n${Number(it.size) || 0} 字节` : '');
  el.pSize.textContent = fsize ? fsize + (fn ? ' | ' : '') : '';
  el.pSize.hidden = !fsize;
  el.pFname.classList.toggle('show', !!fn || !!fsize);
  if (!ext && it._localRes) { syncLocalResInfo(it); ensureVarItems(it); }

  // 点赞数放点赞按钮下面（不放日期后面）：本地文件的是文件名里的「下载时快照」，
  // 线上作品是实时值；两者都只是展示，本地视频那颗心仍是「我喜欢」的开关。
  const ndg = ext ? 0 : Math.round(Number(it.ndigg) || 0);
  el.likeNum.textContent = ext ? fmtNum(it._digg) : (ndg ? fmtNum(ndg) : '喜欢');
  el.favNum.textContent = '收藏';
  // 抖音线上作品：左边这颗是**线上赞**（只读，红=抖音里已经赞过），本地标记走下面两个独立按钮；
  // 本地视频还是老样子，一颗心一颗星都是本地的
  el.pLike.classList.toggle('on', ext ? !!it._digged : !!it.liked);
  el.pLike.title = ext ? '抖音线上点赞（只读，要去抖音里点）'
    : (ndg ? '喜欢（数字是下载时的抖音点赞数）' : '喜欢');
  // 「归档」按钮只留给抖音线上作品（那是真正的下载归档入口）；
  // 本地作品的归档已去除（文件本来就在归档库的目录结构里，再归档是重复复制）
  el.pDl.hidden = !!ext ? false : true;
  archLabel(it);
  // 「素材顺序」只给本地多素材图文（已归档）：打开拖动排序弹层
  if (el.pMatOrd) el.pMatOrd.hidden = !(!ext && it.album && (it.album.files || []).length > 1);
  // 「转码压缩」只给本地单视频（图文/线上作品没有）
  if (el.pTrans) el.pTrans.hidden = !(!ext && !isImg);
  // 「删除 / 打开文件」只对本地作品有意义（线上作品没有本地文件）
  el.pDel.hidden = !!ext;
  el.pOpenFolder.hidden = !!ext;
  el.pFav.hidden = ext;
  el.pFav.classList.toggle('on', !!it.fav);
  el.pLocalLike.hidden = !ext;
  el.pLocalFav.hidden = !ext;
  el.pLocalLike.classList.toggle('on', !!it.liked);
  el.pLocalFav.classList.toggle('on', !!it.fav);
  closeFavMenu();
  el.pFollow.classList.toggle('on', !!it.followed);
  el.pFollow.textContent = it.followed ? '✓' : '+';

  const kw = (ext ? (it.name || '') : titleOf(it)).replace(/[#@][^\s#@]+/g, '').trim().slice(0, 16);
  el.pChipTxt.textContent = kw || showName(it);
  el.pChipSearch.hidden = !kw;

  updateVolIcon();
  el.rateTxt.textContent = S.rate === 1 ? '倍速' : S.rate.toFixed(2).replace(/0$/, '') + 'x';
  el.pLoop.classList.toggle('on', S.loop);
  syncLocalResLabel(it);
  closeQMenu();
  el.pDisc.classList.toggle('spin', isImg ? true : !el.video.paused);

  if (!isImg) {
    el.video.play().then(() => setPlayIcon(true)).catch(() => {
      el.cue.classList.add('show');
      setPlayIcon(false);
    });
  } else {
    el.cue.classList.remove('show');
    setPlayIcon(true);        // 图文的时间线已经在跑，按钮要显示成「暂停」
  }

  // 侧栏开着时播放队列是单作者的 adList，别再按上层列表去续拉（否则 S.idx 越界乱跳）
  if (!adNavOn && !S.playList && S.mode !== 'history' &&
      S.idx >= S.list.length - 6 && S.list.length < S.total) {
    loadList(false);
  }
  syncHash('replace');
  // 侧栏开着时，列表高亮/滚动定位到当前在播的那条（见 adSyncCurrent）
  adSyncCurrent();
  // 上层是「这位作者的本地主页」时，列表与侧栏同源：把上层 S.idx 同步定位到当前这条
  adSyncUpperIdx();
  // 从大屏点进来的播放页：底部进度条显示起止点游标（换条 / 换视频时跟着更新或隐藏）
  if (S.wallPlay) {
    const itKey = String((it && it.id) || '');
    const pin = String(S.wallEntryPin || '');
    const p = wallCurPanel();
    // 固定 key 只用于「播整条图文、但起止点落在单独视频段条目上」这种情况（条目 key 带 ~sN），
    // 其余（含 ~cN 片段副本）一律按当前播的条目 id 走，换条就跟着换
    const pinOk = pin && p && (p.vids || []).indexOf(pin) >= 0 &&
      (pin === itKey || (pin.indexOf('~s') > 0 && itKey.indexOf('~s') < 0 && wallEntryVideo(pin) === itKey));
    if (pinOk) S.wallEntry = pin;
    else { S.wallEntryPin = ''; S.wallEntry = itKey; }
  } else {
    S.wallEntry = '';
    S.wallEntryPin = '';
  }
  dmEnter(it, isImg);
  playTrimPaint();
}

function titleHTML(t) {
  // 话题标蓝（先转义再着色，安全）
  return esc(t).replace(/(#[^\s#@]+)/g, '<span class="tag">$1</span>');
}

function setPlayIcon(playing) {
  el.iPlay.style.display = playing ? 'none' : '';
  el.iPause.style.display = playing ? '' : 'none';
  el.cue.classList.toggle('show', !playing && el.video.readyState >= 2);
  el.pDisc.classList.toggle('spin', playing);
}

let lastSave = 0;
function flushProgress(onlyIfPlaying) {
  const it = curItem();
  if (!it || it._ext || S.playList) return;   // 线上作品没有本地进度可存
  const v = el.video;
  if (!v.duration || v.currentTime < 2) return;
  if (onlyIfPlaying && v.paused && v.currentTime < 2) return;
  post('/api/progress', { id: it.id, pos: v.currentTime, dur: v.duration }).catch(() => {});
  it.pos = v.currentTime;
  it.dur = v.duration;
}

let toastTimer = 0;
function toast(txt, ms) {
  el.toast.textContent = txt;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms || 900);
}
// 立刻收掉当前 toast（并取消定时器）：识别画面跳结果页时用，
// 否则「正在找相似」那种长提示会赖在新页面上十几秒不走。
function hideToast() {
  clearTimeout(toastTimer);
  el.toast.classList.remove('show');
}

/* ───────────── 播放事件 ───────────── */
el.video.addEventListener('loadedmetadata', () => {
  const it = curItem();
  if (el.video.duration) el.tDur.textContent = clock(el.video.duration);
  const rt = it && it._retryAt;
  if (it) it._retryAt = null;
  // 切换本地分辨率版本（原画 ↔ 转码版本）：按切之前的播放位置续播（不弹「从…继续」）
  if (localSeekPending && it && localSeekPending.id === String(it.id || '')) {
    const t0 = localSeekPending.t;
    localSeekPending = null;
    if (t0 > 0.2 && el.video.duration && t0 < el.video.duration - 0.2) {
      try { el.video.currentTime = t0; } catch (e) {}
    }
  } else if (rt != null && rt > 0.3 && el.video.duration && rt < el.video.duration - 0.3) {
    // 出错重试回来的：回到出错前的位置接着播（不弹「从…继续」）
    try { el.video.currentTime = rt; } catch (e) {}
  } else if (it && it.pos > 3 && it.dur && it.pos < it.dur - 4) {
    try { el.video.currentTime = it.pos; } catch (e) {}
    toast('从 ' + clock(it.pos) + ' 继续');
  }
  updateBuf();
  // 从大屏进来的播放页：元数据到了才画起止点游标；设了起止点且当前位置在区间外 → 拉到合适那段起点
  playTrimPaint();
  if (PLAY_TRIM.active && PLAY_TRIM.has && el.video.duration) {
    const segs = PLAY_TRIM.segs || [];
    const cur = el.video.currentTime;
    if (!segs.some((x) => cur >= x[0] - 0.03 && cur <= x[1])) {
      try { el.video.currentTime = trimClampTime(segs, cur); } catch (e) {}
    }
  }
});

el.video.addEventListener('play', () => setPlayIcon(true));
el.video.addEventListener('pause', () => setPlayIcon(false));
el.video.addEventListener('progress', updateBuf);
el.video.addEventListener('played', updateBuf);
el.video.addEventListener('stalled', updateBuf);

el.video.addEventListener('timeupdate', () => {
  const v = el.video;
  const d = v.duration || 0;
  // 拖游标预览期间：进度 / 圆点 / 时间都由图里游标位置维护（playTrimUI 已即时更新），
  // 此时视频停在拖动前的位置，不能被它的 currentTime 覆盖回去；也不判旧起止点循环
  if (PLAY_TRIM.dragging) return;
  // 从大屏进来的播放页：设了起止点就只在 [s, e] 里循环，播到终点自动回到起点（和格子里的行为一致）
  if (PLAY_TRIM.active && PLAY_TRIM.has && PLAY_TRIM.dur > 0) {
    if (playTrimKeyNow() === PLAY_TRIM.vid) {
      const jt = trimJumpTarget(PLAY_TRIM.segs, v.currentTime);
      if (jt != null && Math.abs(jt - v.currentTime) > 0.004) { try { v.currentTime = jt; } catch (e) {} }
      // 多段：播进另一段时把高亮/游标切到当前段（跳到下一段时按目标时间算，避免闪一下旧段）
      if ((PLAY_TRIM.segs || []).length > 1 && v.currentTime) {
        const si = trimHitIndex(PLAY_TRIM.segs, jt != null ? jt : v.currentTime);
        if (si !== PLAY_TRIM.idx) playTrimUI(PLAY_TRIM.segs, si, PLAY_TRIM.dur, PLAY_TRIM.has);
      }
    }
  }
  const pc = d ? (v.currentTime / d) * 100 : 0;
  el.fill.style.width = pc + '%';
  el.dot.style.left = pc + '%';
  el.tCur.textContent = clock(v.currentTime);

  const now = Date.now();
  if (now - lastSave > 5000) { lastSave = now; flushProgress(false); }
});

/* 一条播完该干什么：连播开着就下一条（侧栏单作者队列 / 列表翻页都算），
   关着或到底了就把本条从头再来。`replay` 是各自的「从头再来」——
   视频是 seek 0 + play，图文是回第一段（两者共用这一份推进规则，
   否则图文没有 <video> 的 ended，连播就永远接不上）。 */
function nextOrReplay(replay) {
  if (!S.loop) return replay();               // 连播关：单曲循环，不停在最后一帧
  if (playIdx() < plen() - 1) return showFeed(playIdx() + 1);
  if (adNavOn && adMore && !adLoading) {
    // 侧栏单作者队列：播到已载入的最后一条但还有下一页 → 续拉作者作品再接着播
    adLoadMore(adSeq, adAuthor, { own: adTotal }).then(() => {
      if (adIdx < adList.length - 1) showFeed(adIdx + 1);
      else replay();
    });
    return;
  }
  if (!adNavOn && !S.playList && S.list.length < S.total) {
    loadList(false).then(() => {
      if (playIdx() < plen() - 1) showFeed(playIdx() + 1);
      else replay();                          // 已经是列表最后一个：循环本条
    });
    return;
  }
  replay();                                   // 到底了：循环本条
}

el.video.addEventListener('ended', () => {
  flushProgress(false);
  // 从大屏进来且设了起止点（终点正好在片尾）：播到终点直接回起点循环，不跳到下一条
  if (PLAY_TRIM.active && PLAY_TRIM.has && playTrimKeyNow() === PLAY_TRIM.vid) {
    const segs = PLAY_TRIM.segs || [];
    try { el.video.currentTime = segs.length ? segs[0][0] : PLAY_TRIM.s; } catch (e) {}
    el.video.play().catch(() => {});
    return;
  }
  nextOrReplay(() => {
    try { el.video.currentTime = 0; } catch (e) {}
    el.video.play().catch(() => {});
  });
});

/* 单击 = 播放/暂停，双击 = 喜欢（照抖音：单击延迟 260ms 确认，双击取消单击） */
let clickTimer = null;
el.video.addEventListener('click', () => {
  if (suppressClick) return;
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; }
  clickTimer = setTimeout(() => { clickTimer = null; togglePlay(); }, 260);
});
el.video.addEventListener('dblclick', () => {
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
  doLikeBurst();
});

/* ───────────── 上下滑：整个播放框跟手 + 松手按位移/速度判定 ───────────── */
/* 关键：抖音滑走的不是「画面」，而是**这一条的全部内容**——画面 + 左下文案 + 右侧按钮
   一起平移出去，下一条带着自己的文案从反向升上来。只有底部控制条是固定的。
   以前只 transform 了 .p-slide（里面只有 video/img），文案和按钮原地不动，
   看起来就像「画面单独溜走」，跟原版差得远。 */
let drag = null, suppressClick = false;

function stageH() { return el.pStage.clientHeight || window.innerHeight || 700; }

/* 一条内容涉及的四层：画面 / 左下文案 / 右侧按钮 / 底部控制条 */
/* 底部控制条（进度条 + 播放按钮那一行）在原版里也是**跟着一起划走**的，
   不是钉在原地的浮层，所以它也算这一条内容的一层。 */
function slideLayers() { return [el.pSlide, el.pInfo, el.pRail, el.pBar]; }

function moveLayers(dy, ms, ease) {
  const tr = ms
    ? `transform ${ms}ms ${ease || 'cubic-bezier(.22,.61,.36,1)'}, opacity ${ms}ms linear`
    : 'none';
  const op = dy ? Math.max(0, 1 - Math.abs(dy) / (stageH() * 0.8)) : 1;
  slideLayers().forEach((n) => {
    if (!n) return;
    n.style.transition = tr;
    n.style.transform = dy ? `translateY(${dy}px)` : '';
    n.style.opacity = dy ? op.toFixed(3) : '';
  });
}

/* 换条之后：文案/按钮从来的方向补一点点滑到位，和画面同时落定 */
function enterLayers(dir) {
  const off = (dir > 0 ? 1 : -1) * 90;
  [el.pInfo, el.pRail].forEach((n) => {
    if (!n) return;
    n.style.transition = 'none';
    n.style.transform = `translateY(${off}px)`;
    n.style.opacity = '0';
  });
  void el.pInfo.offsetWidth;
  [el.pInfo, el.pRail].forEach((n) => {
    if (!n) return;
    n.style.transition = 'transform .24s cubic-bezier(.22,.61,.36,1), opacity .24s ease-out';
    n.style.transform = '';
    n.style.opacity = '';
  });
}

function peekFor(dir) {
  const list = playListNow();
  const j = playIdx() + dir;
  if (j < 0 || j >= list.length) return false;
  const it = list[j];
  const src = it._ext ? (it.cover || '') : '/thumb/' + it.id;
  if (!src) return false;
  el.pPeekImg.src = src;
  // 下一条的文案先摆好：上滑时跟着画面一起升上来，不是画面到了文案才冒出来
  const txt = ((it._ext ? (it.name || '') : titleOf(it)) || '').slice(0, 120);
  el.pPeekInfo.innerHTML =
    `<div class="who">@${esc(showName(it))}</div>` +
    (txt ? `<div class="txt">${esc(txt)}</div>` : '');
  el.pPeek.hidden = false;
  el.pPeek.style.transition = 'none';
  el.pPeek.style.transform = dir > 0 ? 'translateY(100%)' : 'translateY(-100%)';
  return true;
}

function dragBegin(y) {
  drag = { y0: y, y: y, t0: performance.now(), dir: 0, peek: false };
  moveLayers(0, 0);
}

function dragTo(y) {
  if (!drag) return;
  let dy = y - drag.y0;
  const list = playListNow();
  if (dy < 0 && playIdx() >= list.length - 1) dy *= 0.3;   // 最后一条：再往上拉是橡皮筋
  if (dy > 0 && playIdx() <= 0) dy *= 0.3;                 // 第一条：再往下拉是橡皮筋
  const dir = dy < 0 ? 1 : -1;
  if (Math.abs(dy) > 3 && (!drag.peek || drag.dir !== dir)) {
    drag.dir = dir;
    drag.peek = peekFor(dir);
  }
  drag.y = y;
  moveLayers(dy, 0);
  if (drag.peek) {
    el.pPeek.style.transform =
      `translateY(calc(${dir > 0 ? '100%' : '-100%'} + ${dy}px))`;
  }
}

function dragFinish() {
  if (!drag) return;
  const d = drag;
  drag = null;
  const dy = d.y - d.y0;
  // 分母至少 100ms：抓取/机械鼠标会在几毫秒内跳一大段，按真实间隔算会被当成「甩」
  const dt = Math.max(100, performance.now() - d.t0);
  const v = dy / dt;                        // px/ms，甩的速度
  const H = stageH();
  const list = playListNow();
  const canNext = playIdx() < list.length - 1;
  const canPrev = playIdx() > 0;
  const far = Math.abs(dy) > Math.min(H * 0.12, 96);
  const fast = Math.abs(v) > 0.5 && Math.abs(dy) > 24;
  const dir = dy < 0 ? 1 : -1;
  const go = Math.abs(dy) > 3 && (far || fast) && (dir > 0 ? canNext : canPrev);

  if (Math.abs(dy) > 6) {
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 420);
  }

  const ease = 'cubic-bezier(.22,.61,.36,1)';
  if (go) {
    // 画面 + 文案 + 按钮一起滑走；下一条的预览同时顶到正位
    moveLayers(dir > 0 ? -H : H, 280, ease);
    if (d.peek) {
      el.pPeek.hidden = false;
      el.pPeek.style.transition = `transform 280ms ${ease}`;
      el.pPeek.style.transform = 'translateY(0)';
    }
    setTimeout(() => {
      showFeed(playIdx() + dir, dir);
      el.pSlide.style.transition = 'none';
      el.pSlide.style.transform = '';
      el.pSlide.style.opacity = '';
      // 控制条也跟着划走了，这一刻原地归位（它不做那 90px 的补位动画）
      if (el.pBar) {
        el.pBar.style.transition = 'none';
        el.pBar.style.transform = '';
        el.pBar.style.opacity = '';
      }
      el.pPeek.style.transition = 'none';
      el.pPeek.hidden = true;
      el.pPeek.style.transform = '';
      void el.pSlide.offsetWidth;
      el.pSlide.style.transition = '';
      if (el.pBar) el.pBar.style.transition = '';
      enterLayers(dir);          // 文案/按钮跟着画面一起落定
    }, 270);
  } else {
    moveLayers(0, 340, ease);
    if (d.peek) {
      el.pPeek.style.transition = 'transform .34s cubic-bezier(.22,.61,.36,1)';
      el.pPeek.style.transform = d.dir > 0 ? 'translateY(100%)' : 'translateY(-100%)';
      setTimeout(() => {
        if (!drag) { el.pPeek.hidden = true; el.pPeek.style.transform = ''; }
      }, 360);
    }
  }
}

const NO_DRAG = '.p-bar,.p-rail,.p-top,.p-info,input,textarea,button,a,.p-img-nav';

el.viewPlay.addEventListener('mousedown', (e) => {
  if (!S.playing || e.button !== 0) return;
  if (e.target.closest(NO_DRAG)) return;
  dragBegin(e.clientY);
});
window.addEventListener('mousemove', (e) => { if (drag) dragTo(e.clientY); });
window.addEventListener('mouseup', () => { if (drag) dragFinish(); });

/* 触屏 / 触控板的本子 */
el.viewPlay.addEventListener('touchstart', (e) => {
  if (!S.playing || e.target.closest(NO_DRAG)) return;
  dragBegin(e.touches[0].clientY);
}, { passive: true });
el.viewPlay.addEventListener('touchmove', (e) => {
  if (!drag) return;
  dragTo(e.touches[0].clientY);
}, { passive: true });
el.viewPlay.addEventListener('touchend', () => { if (drag) dragFinish(); });

const PLAY_ERR_MAX_RETRY = 3;   // 本地视频播放出错最多自动重试几次（不再自动转码）
el.video.addEventListener('error', () => {
  const it = curItem();
  if (!it) return;
  // 抖音线上作品：点赞/收藏里存的是**当时**签的 CDN 直链，带 x-expires，
  // 过几个小时就 403（本地代理回 502）。这时按 aweme_id 找抖音要一条新直链。
  if (it._ext) { refreshExtSrc(it); return; }
  if (!el.video.error || el.video.error.code === 1) return;
  if (!el.video.currentSrc) return;
  // 本地视频的转码版本加载失败（文件可能已被删/在别处删了）：直接退回原画，别卡在错误上
  if (it._localRes) {
    toast('这个分辨率版本打不开了，已切回原画', 3000);
    applyLocalRes(it, '', true);
    return;
  }
  // 本地视频播放出错：**不转码**，直接重试同一路视频（瞬时读盘 / 网络抖动重试通常就好）。
  // 同一条最多自动重试 3 次、间隔逐次加长；稳定播放几秒后计数清零。
  if (it._retryPending) return;
  const n = (it._retryN || 0) + 1;
  if (n > PLAY_ERR_MAX_RETRY) { toast('播放失败，请稍后重试'); return; }
  const at = (isFinite(el.video.currentTime) && el.video.currentTime > 0) ? el.video.currentTime : 0;
  it._retryN = n;
  it._retryAt = at;              // 重试加载出元数据后跳回原位置接着播
  it._retryPending = true;
  toast('播放出错，正在重试…' + (n > 1 ? '（' + n + '/' + PLAY_ERR_MAX_RETRY + '）' : ''), 1200);
  setTimeout(() => {
    it._retryPending = false;
    if (curItem() !== it) return;     // 这期间已经换了别的作品，别把画面拉回来
    const v = el.video;
    try { v.load(); } catch (e) {}
    try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }, 350 * n);
});
// 稳定播起来几秒后清掉重试计数，之后真再遇到瞬时错误还能重新自动重试
el.video.addEventListener('loadeddata', () => {
  const it = curItem();
  if (!it) return;
  clearTimeout(it._retryTimer);
  it._retryTimer = setTimeout(() => {
    if (curItem() === it && !el.video.error) it._retryN = 0;
  }, 4000);
});

/* 线上作品直链失效（CDN 签名过期 → 本地代理 502）时，按 aweme_id 找抖音重签一条，
   换上去接着播。**后端会顺手把新地址写回点赞/收藏快照**（/api/dy/resync），
   所以同一条作品只在真过期时刷一次，下次点开直接用新的，不再重复刷。
   5 秒内只重试一次，避免死循环。 */
async function resyncMedia(it) {
  if (!it || it._resyncing) return false;
  const aid = String(it.id || '').replace(/\D/g, '');
  if (!aid) return false;
  // 同一条作品最多自愈两次：真下不来是抖音侧的问题，别无限重试
  if ((it._resyncN || 0) >= 2) return false;
  it._resyncing = true;
  it._resyncN = (it._resyncN || 0) + 1;
  try {
    const d = await api('/api/dy/resync?id=' + encodeURIComponent(aid)).catch(() => null);
    if (!d || !d.ok) {
      toast((d && d.error) ? ('刷新直链失败：' + d.error) : '直链失效了，抖音这次没给新的');
      return false;
    }
    if (d.imgs && d.imgs.length) it._imgs = d.imgs;
    if (d.music) it._music = d.music;
    if (d.music_title) it._musicTitle = d.music_title;
    if (d.digg) it._digg = d.digg;
    if (d.digged !== undefined) it._digged = !!d.digged;
    if (d.src) { it._src = d.src; it._src0 = it._src0 || d.src; }
    if (it._digg && el.likeNum && S.playing) el.likeNum.textContent = fmtNum(it._digg);
    if (el.pLike) el.pLike.classList.toggle('on', !!it._digged);
    return true;
  } finally {
    setTimeout(() => { it._resyncing = false; }, 5000);
  }
}

async function refreshExtSrc(it) {
  if (it._refreshing) return;
  it._refreshing = true;
  const at = el.video.currentTime || 0;
  const was = !el.video.paused;
  try {
    const ok = await resyncMedia(it);
    if (!ok || !it._src) return;
    el.video.src = it._src;
    el.video.load();
    if (at > 0.5) { try { el.video.currentTime = at; } catch (e) {} }
    if (was) el.video.play().catch(() => {});
  } finally {
    setTimeout(() => { it._refreshing = false; }, 5000);
  }
}

function updateBuf() {
  const v = el.video;
  if (!v.duration || !v.buffered.length) return;
  let end = 0;
  for (let i = 0; i < v.buffered.length; i++) {
    if (v.buffered.start(i) <= v.currentTime + 0.4) end = Math.max(end, v.buffered.end(i));
  }
  el.buf.style.width = (end / v.duration) * 100 + '%';
}

function togglePlay() {
  if (imgTL) {                       // 图文：暂停/继续整条时间线（含背景音乐）
    imgTL.playing = !imgTL.playing;
    imgTL.last = 0;
    const v = imgVideoAt(imgTL.i);
    if (v) {
      if (imgTL.playing) v.play().catch(() => {});
      else { try { v.pause(); } catch (e) {} }
    }
    el.pImg.classList.toggle('paused', !imgTL.playing);
    if (imgTL.playing) resumeAudio(); else pauseAudio();
    setPlayIcon(imgTL.playing);
    return;
  }
  if (el.video.paused) el.video.play().catch(() => {});
  else el.video.pause();
}
el.btnPlay.onclick = togglePlay;

/* 音量：原版 xgplayer 是「图标 + 竖向弹出滑杆」，不是横向展开的内联滑杆。
   这里做成浮层下拉框：鼠标移上去（或点图标）浮出，上面百分比、下面竖槽可拖。 */
function paintVol() {
  const p = S.muted ? 0 : Math.round(S.volume * 100);
  if (el.vVal) el.vVal.textContent = String(p);
  if (el.vFill) el.vFill.style.height = p + '%';
  if (el.vDot) el.vDot.style.bottom = p + '%';
}

function updateVolIcon() {
  const off = S.muted || S.volume === 0;
  el.iVol.style.display = off ? 'none' : '';
  el.iVolOff.style.display = off ? '' : 'none';
  paintVol();
  // 图文里夹的视频片段：有统一背景音乐时一律静音（原版就是这样）；
  // 本地老归档没有 bgm 时，片段得自己出声（imgTL.muteSeg = false）
  if (el.pImgTrack) {
    const segMute = (imgTL && imgTL.muteSeg === false) ? false : true;
    el.pImgTrack.querySelectorAll('video').forEach((v) => {
      v.muted = segMute;
      v.volume = segMute ? 1 : (S.muted ? 0 : Math.min(1, S.volume));
    });
  }
  if (el.pAudio && el.pAudio.dataset.src) {
    el.pAudio.volume = S.muted ? 0 : Math.min(1, S.volume);
  }
}

function setVol(v) {
  v = Math.min(1, Math.max(0, v));
  S.volume = v;
  S.muted = v === 0;
  el.video.volume = v;
  el.video.muted = S.muted;
  localStorage.setItem('vol', String(v));
  localStorage.setItem('muted', S.muted ? '1' : '0');
  updateVolIcon();
}

function openVMenu() {
  if (!el.vMenu || !el.vMenu.hidden) return;
  el.vMenu.hidden = false;
  paintVol();
}
function closeVMenu() {
  if (!el.vMenu || el.vMenu.hidden || volDrag) return;
  el.vMenu.hidden = true;
}

el.pMute.onclick = (e) => {
  if (e && e.stopPropagation) e.stopPropagation();
  S.muted = !S.muted;
  el.video.muted = S.muted;
  localStorage.setItem('muted', S.muted ? '1' : '0');
  if (!S.muted && S.volume === 0) {
    S.volume = 0.7;
    el.video.volume = 0.7;
    localStorage.setItem('vol', '0.7');
  }
  updateVolIcon();
  if (e) openVMenu();                // 鼠标点一下也把浮层带出来，方便直接拖（键盘 M 不弹）
  toast(S.muted ? '已静音' : '已取消静音');
};

/* 竖向滑杆拖拽（自己算，range 输入框做竖向在 Chrome 上不可靠） */
let volDrag = false;
function volFromY(y) {
  const r = el.vTrack.getBoundingClientRect();
  return Math.min(1, Math.max(0, (r.bottom - y) / r.height));
}
if (el.vTrack) {
  el.vTrack.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    volDrag = true;
    el.vTrack.setPointerCapture(e.pointerId);
    setVol(volFromY(e.clientY));
  });
  el.vTrack.addEventListener('pointermove', (e) => {
    if (volDrag) setVol(volFromY(e.clientY));
  });
  ['pointerup', 'pointercancel'].forEach((ev) =>
    el.vTrack.addEventListener(ev, () => { volDrag = false; }));
}
if (el.pVolWrap) {
  el.pVolWrap.addEventListener('mouseenter', openVMenu);
  el.pVolWrap.addEventListener('mouseleave', () => setTimeout(closeVMenu, 140));
}
/* 滚轮微调：±5% */
if (el.pVolWrap) {
  el.pVolWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    openVMenu();
    setVol((S.muted ? 0 : S.volume) + (e.deltaY < 0 ? 0.05 : -0.05));
  }, { passive: false });
}

/* 倍速：原版是**下拉框**（0.5 / 0.75 / 1.0 / 1.25 / 1.5 / 2.0），不是点一下轮换，
   所以这里做成跟清晰度一样的弹出菜单，当前档位打勾。 */
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function setRate(r) {
  S.rate = r;
  el.video.playbackRate = r;
  localStorage.setItem('rate', String(r));
  el.rateTxt.textContent = r === 1 ? '倍速' : r.toFixed(2).replace(/0$/, '') + 'x';
}

function closeSMenu() { if (el.sMenu && !el.sMenu.hidden) el.sMenu.hidden = true; }

function openSMenu() {
  if (!el.sMenu) return;
  if (!el.sMenu.hidden) return closeSMenu();
  closeQMenu();
  closeVMenu();
  el.sMenu.hidden = false;
  el.sMenu.innerHTML = SPEEDS.map((r) =>
    `<button data-r="${r}"${r === S.rate ? ' class="on"' : ''}>` +
    `${r.toFixed(2).replace(/0$/, '')}x</button>`).join('');
  el.sMenu.querySelectorAll('button').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      setRate(Number(b.dataset.r));
      closeSMenu();
      toast('倍速 ' + S.rate + 'x');
    };
  });
}
el.pRate.onclick = (e) => { e.stopPropagation(); openSMenu(); };

function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (el.viewPlay.requestFullscreen) el.viewPlay.requestFullscreen().catch(() => {});
}
el.pFull.onclick = toggleFull;

/* ── 从大屏点进来的满屏播放页：在底部大进度条上调起止点（大屏格子太小不好拖） ── */
let PLAY_TRIM = { active: false, vid: '', s: 0, e: 0, dur: 0, has: false, dragging: false, segs: [], idx: 0 };
function playTrimKeyNow() {
  const it = curItem();
  const cid = String((it && it.id) || '');
  if (!S.wallPlay) return cid;
  const p = wallCurPanel();
  // 同视频多片段：条目 key 可能带 ~cN；片段副本打开基础作品时用固定的 S.wallEntryPin
  const pin = String(S.wallEntryPin || S.wallEntry || '');
  if (pin && p && (p.vids || []).indexOf(pin) >= 0) return pin;
  return cid;
}
function playTrimTarget() {
  if (!S.wallPlay) return null;
  const vid = playTrimKeyNow();
  const p = wallCurPanel();
  if (!vid || !p || (p.vids || []).indexOf(vid) < 0) return null;
  return { vid, p };
}

/* ── 起止点游标拖拽预览（两个东西分开）──
   ① 悬浮小浮窗：贴着进度条上方、跟着游标位置走的小标签（「起点 0:07 · 第 1/2 段」），只是提示；
   ② 拖拽预览：拖动时把播放器直接 seek 到游标位置（暂停状态），播放内容/画面跟着变，松手才落库、恢复播放。
   连续 pointermove 合并成「同一时刻只有一个 seek，最新目标排队」（seekCoalesce）；
   不再用 ffmpeg 抽帧（本地视频前端 seek 的延迟和它同一量级，少一层请求和 CPU 开销）。 */
const TRIM_TIP = { box: null, lab: null, seq: 0 };

function trimTipShow(x, barTop, label, seq) {
  const root = document.fullscreenElement || document.body;
  let box = TRIM_TIP.box;
  if (!box) {
    box = document.createElement('div');
    box.className = 'tprev';
    box.hidden = true;
    const lab = document.createElement('b');
    box.appendChild(lab);
    TRIM_TIP.box = box; TRIM_TIP.lab = lab;
  }
  if (box.parentNode !== root) root.appendChild(box);
  TRIM_TIP.seq = seq;
  TRIM_TIP.lab.textContent = label || '';
  box.hidden = false;
  const bw = box.offsetWidth || 96, bh = box.offsetHeight || 24;
  const vw = window.innerWidth || 1280;
  const left = Math.max(8, Math.min(vw - bw - 8, x - bw / 2));
  // 贴在进度条上沿正上方（跟着进度条走，不跟着鼠标上下飘）
  const top = Math.max(4, barTop - bh - 7);
  box.style.left = Math.round(left) + 'px';
  box.style.top = Math.round(top) + 'px';
}
function trimPrevHide() {
  if (TRIM_TIP.box) TRIM_TIP.box.hidden = true;
}

/* ── 所有播放框的进度条：悬浮小图（前端抽帧） + 合并式 seek 拖拽 ──
   悬浮小图：暂停状态/播放状态都能看，一条隐身 <video> 单飞 seek → canvas 抽一帧 → JPEG dataURL；
   同一时刻只跑一个请求（新目标覆盖旧的），按 (源地址, 时间) 缓存；图文里的图片素材直接显示原图。 */
const HOV_T = { box: null, img: null, lab: null, seq: 0, ax: 0, at: 0,
  cache: new Map(), q: null, busy: false, v: null, vsrc: '', tok: 0 };

function hovThumbPlace() {
  const box = HOV_T.box;
  if (!box || box.hidden) return;
  const bw = box.offsetWidth || 120, bh = box.offsetHeight || 30;
  const vw = window.innerWidth || 1280;
  const left = Math.max(8, Math.min(vw - bw - 8, HOV_T.ax - bw / 2));
  let top = HOV_T.at - bh - 8;
  if (top < 4) top = HOV_T.at + 24;      // 进度条贴着屏幕上沿时改到下面，别被裁掉
  box.style.left = Math.round(left) + 'px';
  box.style.top = Math.round(top) + 'px';
}
function hovThumbBox() {
  let box = HOV_T.box;
  if (!box) {
    box = document.createElement('div');
    box.className = 'hthumb';
    box.hidden = true;
    const im = document.createElement('img');
    im.alt = '';
    im.addEventListener('load', hovThumbPlace);
    const lab = document.createElement('b');
    box.appendChild(im);
    box.appendChild(lab);
    HOV_T.box = box; HOV_T.img = im; HOV_T.lab = lab;
  }
  const root = document.fullscreenElement || document.body;
  if (box.parentNode !== root) root.appendChild(box);
  return box;
}
function hovThumbShow(x, barTop, label) {
  const box = hovThumbBox();
  HOV_T.ax = x; HOV_T.at = barTop;
  HOV_T.lab.textContent = label || '';
  box.hidden = false;
  hovThumbPlace();
  return ++HOV_T.seq;
}
function hovThumbImg(src) {
  const im = HOV_T.img;
  if (!im) return;
  if (!src) { if (im.hasAttribute('src')) im.removeAttribute('src'); return; }
  if (im.getAttribute('src') !== src) im.src = src;
}
function hovThumbHide() {
  HOV_T.seq++;
  HOV_T.q = null;
  if (HOV_T.box) HOV_T.box.hidden = true;
}
function hovFrameVideo() {
  if (HOV_T.v) return HOV_T.v;
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(v);
  HOV_T.v = v;
  return v;
}
function hovFramePump() {
  const S0 = HOV_T;
  if (S0.busy) return;
  const w = S0.q;
  if (!w) return;
  S0.q = null;
  S0.busy = true;
  const tok = ++S0.tok;
  const v = hovFrameVideo();
  let guard = 0;
  const end = (url) => {
    if (S0.tok !== tok) return;
    if (guard) { clearTimeout(guard); guard = 0; }
    S0.busy = false;
    if (url) {
      S0.cache.set(w.ck, url);
      while (S0.cache.size > 240) S0.cache.delete(S0.cache.keys().next().value);
    }
    try { w.cb(url || ''); } catch (e) {}
    hovFramePump();
  };
  const draw = () => {
    if (S0.tok !== tok) return;
    try {
      if (!v.videoWidth || !v.videoHeight) return end('');
      const W = 176;
      const H = Math.max(1, Math.round(W * v.videoHeight / v.videoWidth));
      const cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      cv.getContext('2d').drawImage(v, 0, 0, W, H);
      end(cv.toDataURL('image/jpeg', 0.72));
    } catch (e) { end(''); }
  };
  const seekNow = () => {
    if (S0.tok !== tok) return;
    const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
    const t = dur > 0 ? Math.max(0, Math.min(dur - 0.04, w.t)) : Math.max(0, w.t || 0);
    let fired = false;
    let to = 0;
    const onSeeked = () => {
      if (fired) return;
      fired = true;
      clearTimeout(to);
      v.removeEventListener('seeked', onSeeked);
      draw();
    };
    v.addEventListener('seeked', onSeeked);
    to = setTimeout(onSeeked, 900);
    try { v.currentTime = t; } catch (e) { clearTimeout(to); v.removeEventListener('seeked', onSeeked); end(''); }
  };
  const waitMeta = () => {
    const onMeta = () => { v.removeEventListener('loadedmetadata', onMeta); v.removeEventListener('error', onErr); seekNow(); };
    const onErr = () => { v.removeEventListener('loadedmetadata', onMeta); v.removeEventListener('error', onErr); S0.vsrc = ''; end(''); };
    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('error', onErr);
  };
  guard = setTimeout(() => {
    if (S0.tok !== tok) return;
    S0.vsrc = '';
    end('');
  }, 3000);
  if (S0.vsrc !== w.src) {
    S0.vsrc = w.src;
    waitMeta();
    try { v.src = w.src; v.load(); } catch (e) { end(''); }
  } else if (v.readyState >= 1) {
    seekNow();
  } else {
    waitMeta();
  }
}
function hovFrameGet(src, t, cb) {
  const tq = Math.max(0, Math.round((Number(t) || 0) * 4) / 4);
  const ck = src + '|' + tq.toFixed(2);
  const hit = HOV_T.cache.get(ck);
  if (hit) { cb(hit); return; }
  HOV_T.q = { src, t: tq, ck, cb };
  hovFramePump();
}
// 图文轮播：按时间轴比例 p 取「第几段 + 段内位置」，图片直接给原图、视频给段内时间（秒）
function albumHoverInfo(al, p) {
  if (!al || !al.files || !al.files.length) return null;
  const total = al.total() || 1;
  const pos = Math.max(0, Math.min(total - 1, p * total));
  const k = al.indexAt(pos);
  let acc = 0;
  for (let j = 0; j < k; j++) acc += al.slot(j);
  const f = al.files[k] || {};
  const lab = clock(pos / 1000);
  if (f.k === 'video') return { kind: 'video', src: f.url, t: Math.max(0, (pos - acc) / 1000), label: lab };
  return { kind: 'img', src: f.url, label: lab };
}
// 给任意进度条挂悬浮小图：provider(p) → {kind:'img'|'video', src, t, label} | null
function bindBarHover(track, provider, busy) {
  if (!track) return;
  track.addEventListener('pointermove', (e) => {
    if (busy && busy()) { hovThumbHide(); return; }
    const r = track.getBoundingClientRect();
    if (!r.width) return;
    const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const info = provider(p);
    if (!info || !info.src) { hovThumbHide(); return; }
    const seq = hovThumbShow(r.left + p * r.width, r.top, info.label);
    if (info.kind === 'img') { hovThumbImg(info.src); return; }
    const tq = Math.max(0, Math.round((Number(info.t) || 0) * 4) / 4);
    const ck = info.src + '|' + tq.toFixed(2);
    const hit = HOV_T.cache.get(ck);
    if (hit) { hovThumbImg(hit); return; }
    hovThumbImg('');                       // 别让上一条视频的旧帧留在新位置上
    hovFrameGet(info.src, info.t, (url) => {
      if (HOV_T.seq !== seq) return;
      hovThumbImg(url || '');
    });
  });
  track.addEventListener('pointerleave', () => { hovThumbHide(); });
  track.addEventListener('pointercancel', () => { hovThumbHide(); });
}
// 合并式 seek：同一时刻只让播放器 seek 一次，新目标排队覆盖（拖进度条 / 拖游标共用）
function coalescedSeeker(v, dur) {
  const isReal = (typeof HTMLVideoElement !== 'undefined') && (v instanceof HTMLVideoElement);
  let busy = false, want = null, timer = 0, alive = true;
  const total = () => {
    const d = (v && v.duration && isFinite(v.duration)) ? v.duration : (dur || 0);
    return d || 0;
  };
  const done = () => {
    if (!busy) return;
    busy = false;
    if (timer) { clearTimeout(timer); timer = 0; }
    try { v.removeEventListener('seeked', done); } catch (e) {}
    if (want != null && alive) fire();
  };
  const fire = () => {
    if (!alive || busy || want == null) return;
    const d = total();
    const tt = Math.max(0, Math.min(d, want));
    const tq = Math.round(tt * 100) / 100;
    want = null;
    if (isReal && Math.abs((v.currentTime || 0) - tq) < 0.012) return;
    busy = true;
    try { v.addEventListener('seeked', done); } catch (e) {}
    timer = setTimeout(done, 450);
    try { v.currentTime = tq; } catch (e) { done(); return; }
    if (!isReal) done();
  };
  return {
    seek(t) { if (!alive) return; want = Math.max(0, Number(t) || 0); if (!busy) fire(); },
    finish() { alive = false; want = null; if (timer) { clearTimeout(timer); timer = 0; } }
  };
}
// 一次拖拽的预览控制器：拖游标 → 播放器直接 seek（合并式，最新目标排队）+ 进度条上方小浮窗
function trimPreviewMake(v, vid, dur, small, noFrame) {
  const seq = ++TRIM_TIP.seq;
  const isReal = (typeof HTMLVideoElement !== 'undefined') && (v instanceof HTMLVideoElement);
  let alive = true;
  let busy = false, want = null, timer = 0;
  const done = () => {
    if (!busy) return;
    busy = false;
    if (timer) { clearTimeout(timer); timer = 0; }
    try { v.removeEventListener('seeked', done); } catch (e) {}
    if (want != null && alive) fire();
  };
  const fire = () => {
    if (!alive || busy || want == null) return;
    const tt = Math.max(0, Math.min(dur, want));
    want = null;
    if (isReal && Math.abs((v.currentTime || 0) - tt) < 0.012) return;
    busy = true;
    try { v.addEventListener('seeked', done); } catch (e) {}
    timer = setTimeout(done, 500);
    try { v.currentTime = tt; } catch (e) { done(); return; }
    // 图文轮播的假播放器不走 seeked 事件：currentTime 是同步 setter，直接结束这一轮
    if (!isReal) done();
  };
  return {
    preview(t, x, barTop, label) {
      if (!alive) return;
      trimTipShow(x, barTop, label, seq);
      want = Math.max(0, Math.min(dur, t));
      if (!busy) fire();
    },
    finish() {
      alive = false;
      want = null;
      if (timer) { clearTimeout(timer); timer = 0; }
      if (TRIM_TIP.seq === seq) trimPrevHide();
    }
  };
}

// 只画游标 / 片段区 / 提示（拖动过程中直接用它；数据源单独走 playTrimPaint）
function playTrimUI(segs, idx, dur, has) {
  segs = (segs && segs.length ? segs : [[0, dur || 0]]).map((x) => [Number(x[0]) || 0, Number(x[1]) || 0]);
  idx = Math.max(0, Math.min(segs.length - 1, idx | 0));
  const s = segs[idx][0], e = segs[idx][1];
  PLAY_TRIM.s = s; PLAY_TRIM.e = e; PLAY_TRIM.dur = dur; PLAY_TRIM.has = !!has;
  PLAY_TRIM.segs = segs.map((x) => [x[0], x[1]]); PLAY_TRIM.idx = idx;
  // 每一段一条金色区间：#pSel 是第一段，其余动态补在 #pTrimA 前
  const bars = [];
  if (el.pSel) bars.push(el.pSel);
  if (el.pTrack) {
    el.pTrack.querySelectorAll('.p-sel.ps-x').forEach((n) => bars.push(n));
    while (bars.length < segs.length) {
      const x = document.createElement('div');
      x.className = 'p-sel ps-x';
      if (el.pTrimA) el.pTrack.insertBefore(x, el.pTrimA); else el.pTrack.appendChild(x);
      bars.push(x);
    }
  }
  const durv = dur > 0 ? dur : 1;
  bars.forEach((b, i) => {
    if (i >= segs.length) { b.style.display = 'none'; return; }
    b.style.display = '';
    b.hidden = false;
    const fa = Math.max(0, Math.min(1, segs[i][0] / durv));
    const fb = Math.max(0, Math.min(1, segs[i][1] / durv));
    b.style.left = (Math.min(fa, fb) * 100).toFixed(2) + '%';
    b.style.width = (Math.abs(fb - fa) * 100).toFixed(2) + '%';
    b.classList.toggle('on', i === idx && segs.length > 1);
  });
  const fa = dur > 0 ? Math.max(0, Math.min(1, s / dur)) : 0;
  const fb = dur > 0 ? Math.max(0, Math.min(1, e / dur)) : 1;
  if (el.pTrimA) { el.pTrimA.hidden = false; el.pTrimA.style.left = (fa * 100).toFixed(2) + '%'; }
  if (el.pTrimB) { el.pTrimB.hidden = false; el.pTrimB.style.left = (fb * 100).toFixed(2) + '%'; }
  if (el.pBar) el.pBar.classList.add('ptrim-on');
  const multi = segs.length > 1;
  if (el.pTrimTip) {
    el.pTrimTip.hidden = false;
    const txt = has
      ? (multi
        ? `多段起止点 · 第 ${idx + 1}/${segs.length} 段 ${clock(s)} ~ ${clock(e)} · 按顺序循环播放`
        : `起止点 ${clock(s)} ~ ${clock(e)} · 播到终点自动回到起点循环`)
      : '拖动金色游标设置起止点（播到终点回到起点循环）';
    if (el.pTrimTxt) el.pTrimTxt.textContent = txt;
    else el.pTrimTip.textContent = txt;
    if (el.pTrimPrev) el.pTrimPrev.style.display = multi ? '' : 'none';
    if (el.pTrimNext) el.pTrimNext.style.display = multi ? '' : 'none';
    if (el.pTrimSegN) {
      el.pTrimSegN.style.display = multi ? '' : 'none';
      el.pTrimSegN.textContent = `${idx + 1}/${segs.length}`;
    }
    if (el.pTrimAdd) el.pTrimAdd.disabled = false;
    if (el.pTrimDel) el.pTrimDel.style.display = has ? '' : 'none';
  }
}
function playTrimPaint() {
  const tg = playTrimTarget();
  const v = el.video;
  const dur = (v && v.duration && isFinite(v.duration)) ? v.duration : 0;
  if (!tg || !dur || v.hidden) {
    PLAY_TRIM = { active: false, vid: '', s: 0, e: 0, dur: 0, has: false, dragging: false, segs: [], idx: 0 };
    if (el.pSel) el.pSel.hidden = true;
    if (el.pTrack) el.pTrack.querySelectorAll('.p-sel.ps-x').forEach((n) => n.remove());
    if (el.pTrimA) el.pTrimA.hidden = true;
    if (el.pTrimB) el.pTrimB.hidden = true;
    if (el.pBar) el.pBar.classList.remove('ptrim-on', 'ptrim-dragging');
    if (el.pTrimTip) el.pTrimTip.hidden = true;
    return;
  }
  const t = (tg.p.trims || {})[tg.vid] || null;
  const raw = trimSegsOf(t, dur);
  const has = raw.length > 0;
  const segs = has ? raw : [[0, dur]];
  const same = PLAY_TRIM.active && PLAY_TRIM.vid === tg.vid;
  const keepIdx = same ? (PLAY_TRIM.idx | 0) : 0;
  const idx = Math.max(0, Math.min(segs.length - 1, keepIdx));
  PLAY_TRIM = { active: true, vid: tg.vid, s: segs[idx][0], e: segs[idx][1], dur, has, dragging: !!PLAY_TRIM.dragging, segs, idx };
  playTrimUI(segs, idx, dur, has);
}
function bindPlayTrimHandle(hEl, which) {
  if (!hEl) return;
  hEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const v = el.video;
    const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
    if (!(dur > 0)) { toast('视频时长还没读出来，稍等一下再拖游标'); return; }
    if (!PLAY_TRIM.active) playTrimPaint();
    if (!PLAY_TRIM.active) return;
    const tr = el.pTrack.getBoundingClientRect();
    const vid = PLAY_TRIM.vid;
    const segs = (PLAY_TRIM.segs && PLAY_TRIM.segs.length ? PLAY_TRIM.segs : [[0, dur]]).map((x) => [x[0], x[1]]);
    const idx = Math.max(0, Math.min(segs.length - 1, PLAY_TRIM.idx | 0));
    let s0 = segs[idx][0], e0 = segs[idx][1];
    const minGap = Math.min(0.1, dur * 0.01);
    // 拖拽预览：拖游标时暂停播放；进度 / 时间 / 游标立即跟手，游标上方显示低清预览帧（松手恢复播放状态）
    const wasPlaying = !v.paused;
    if (wasPlaying) { try { v.pause(); } catch (err) {} }
    PLAY_TRIM.dragging = true;
    const pv = trimPreviewMake(v, vid, dur, false, false);
    try { hEl.setPointerCapture(e.pointerId); } catch (err) {}
    hEl.classList.add('drag');
    if (el.pBar) el.pBar.classList.add('ptrim-dragging');
    const onMove = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      ev.preventDefault();
      const x = Math.max(0, Math.min(1, (ev.clientX - tr.left) / Math.max(1, tr.width)));
      const t = x * dur;
      if (which === 'a') s0 = Math.max(0, Math.min(e0 - minGap, t));
      else e0 = Math.min(dur, Math.max(s0 + minGap, t));
      segs[idx] = [s0, e0];
      playTrimUI(segs, idx, dur, true);
      const tt = which === 'a' ? s0 : e0;
      // 进度条 / 圆点 / 时间立即跟到当前游标位置（拖动期间 timeupdate 已跳过，不会被视频真实进度覆盖）
      const pc2 = Math.max(0, Math.min(100, (tt / dur) * 100));
      if (el.fill) el.fill.style.width = pc2 + '%';
      if (el.dot) el.dot.style.left = pc2 + '%';
      if (el.tCur) el.tCur.textContent = clock(tt);
      const hx = tr.left + Math.max(0, Math.min(1, tt / dur)) * tr.width;
      pv.preview(tt, hx, tr.top,
        (which === 'a' ? '起点 ' : '终点 ') + clock(tt) + (segs.length > 1 ? ` · 第 ${idx + 1}/${segs.length} 段` : ''));
    };
    const onUp = async (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      hEl.classList.remove('drag');
      if (el.pBar) el.pBar.classList.remove('ptrim-dragging');
      pv.finish();
      const p = wallCurPanel();
      const resume = () => {
        PLAY_TRIM.dragging = false;
        if (wasPlaying) { try { v.play().catch(() => {}); } catch (err) {} }
      };
      if (!p) { playTrimPaint(); resume(); return; }
      const allSegs = segs.map((x) => [+x[0].toFixed(3), +x[1].toFixed(3)]);
      const full = (allSegs.length === 1 && allSegs[0][0] <= 0.05 && allSegs[0][1] >= dur - 0.05);
      try {
        const body = full
          ? { action: 'trim', id: p.id, vid, s: 0, e: 0 }
          : (allSegs.length === 1
            ? { action: 'trim', id: p.id, vid, s: allSegs[0][0], e: allSegs[0][1] }
            : { action: 'trim', id: p.id, vid, segs: allSegs });
        await wallOp(body);
        // 松手把视频定位到最后拖到的位置（拖起点→起点；拖终点→终点，播放中会自然回到下一段/起点）
        if (!full) {
          const cur = allSegs[idx] || allSegs[0];
          const go = which === 'a' ? cur[0] : cur[1];
          try { v.currentTime = go; } catch (err) {}
        }
        playTrimPaint();
        resume();
        if (full) toast('已清除起止点，整段播放');
        else if (allSegs.length > 1) toast(`已设 ${allSegs.length} 段起止点（按顺序循环播放）`);
        else toast(`起止点：${clock(allSegs[0][0])} ~ ${clock(allSegs[0][1])}（播到终点自动回到起点循环）`);
      } catch (err) { toast(String(err.message || err)); playTrimPaint(); resume(); }
    };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}
/* ── 多段起止点：加一段 / 删本段 / 上一段·下一段（提示条上的小按钮） ── */
function playTrimSaveSegs(segs) {
  const p = wallCurPanel();
  if (!p || !PLAY_TRIM.active) return Promise.resolve();
  const vid = PLAY_TRIM.vid, dur = PLAY_TRIM.dur;
  const arr = (segs || []).map((x) => [+x[0].toFixed(3), +x[1].toFixed(3)])
    .filter((x) => x[1] > x[0] + 0.05).sort((a, b) => a[0] - b[0]);
  const full = (arr.length === 1 && arr[0][0] <= 0.05 && arr[0][1] >= dur - 0.05);
  const body = (!arr.length || full)
    ? { action: 'trim', id: p.id, vid, s: 0, e: 0 }
    : (arr.length === 1
      ? { action: 'trim', id: p.id, vid, s: arr[0][0], e: arr[0][1] }
      : { action: 'trim', id: p.id, vid, segs: arr });
  return wallOp(body);
}
async function playTrimAddSeg() {
  if (!PLAY_TRIM.active) return;
  const dur = PLAY_TRIM.dur, v = el.video;
  if (!(dur > 0)) return;
  const had = !!PLAY_TRIM.has;
  let segs = (PLAY_TRIM.segs || []).map((x) => [x[0], x[1]]);
  let want = null;
  if (!had) {
    // 还没设过起止点：以当前播放位置为界拆成前后两段（第一段 0~t，第二段 t~末尾）
    let t = Math.max(0, Math.min(dur, v.currentTime || 0));
    if (t < 0.5) t = Math.min(dur, 3);
    if (t > dur - 0.5) t = Math.max(0, dur - 3);
    if (!(t > 0.5 && t < dur - 0.5)) { toast('视频太短，不用分段'); return; }
    segs = [[0, +t.toFixed(3)], [+t.toFixed(3), +dur.toFixed(3)]];
    want = segs[1];
  } else {
    // 已有起止点：在当前位置附近加一段（默认 1~3 秒，再拖游标细调）
    const len = Math.max(1, Math.min(3, dur * 0.15));
    const t = Math.max(0, Math.min(dur - Math.min(len, dur - 0.1), v.currentTime || 0));
    let ne = Math.min(dur, t + len);
    let ns = +t.toFixed(3); ne = +ne.toFixed(3);
    if (ne - ns < 0.1) { ns = Math.max(0, +(dur - len).toFixed(3)); ne = +dur.toFixed(3); }
    want = [ns, ne];
    segs.push(want);
    segs.sort((a, b) => a[0] - b[0]);
  }
  try {
    await playTrimSaveSegs(segs);
    playTrimPaint();
    const cur = PLAY_TRIM.segs || [];
    let pick = cur.length - 1;
    if (want) {
      const f = cur.findIndex((x) => Math.abs(x[0] - want[0]) < 0.002 && Math.abs(x[1] - want[1]) < 0.002);
      if (f >= 0) pick = f;
    }
    PLAY_TRIM.idx = Math.max(0, Math.min(cur.length - 1, pick));
    playTrimUI(PLAY_TRIM.segs, PLAY_TRIM.idx, PLAY_TRIM.dur, PLAY_TRIM.has);
    try { v.currentTime = PLAY_TRIM.s; } catch (err) {}
    toast(`已加一段（第 ${PLAY_TRIM.idx + 1}/${cur.length} 段）：拖动金色游标设置这一段起止点`);
  } catch (err) { toast(String(err.message || err)); playTrimPaint(); }
}
async function playTrimDelSeg() {
  if (!PLAY_TRIM.active || !PLAY_TRIM.has) return;
  const segs = (PLAY_TRIM.segs || []).map((x) => [x[0], x[1]]);
  const idx = Math.max(0, Math.min(segs.length - 1, PLAY_TRIM.idx | 0));
  segs.splice(idx, 1);
  try {
    await playTrimSaveSegs(segs);
    playTrimPaint();
    if (PLAY_TRIM.active) {
      const cur = PLAY_TRIM.segs || [];
      const ni = Math.max(0, Math.min(cur.length - 1, idx));
      playTrimUI(PLAY_TRIM.segs, ni, PLAY_TRIM.dur, PLAY_TRIM.has);
      try { el.video.currentTime = PLAY_TRIM.s; } catch (err) {}
    }
    if (!segs.length) toast('已删掉起止点，整段播放');
    else if ((PLAY_TRIM.segs || []).length > 1) toast(`已删掉这一段，还剩 ${PLAY_TRIM.segs.length} 段`);
    else toast('只剩一段起止点了');
  } catch (err) { toast(String(err.message || err)); playTrimPaint(); }
}
function playTrimStepSeg(dir) {
  if (!PLAY_TRIM.active) return;
  const segs = PLAY_TRIM.segs || [];
  if (segs.length < 2) return;
  const idx = (PLAY_TRIM.idx + dir + segs.length) % segs.length;
  playTrimUI(segs, idx, PLAY_TRIM.dur, PLAY_TRIM.has);
  try { el.video.currentTime = PLAY_TRIM.segs[idx][0]; } catch (err) {}
}
if (el.pTrimAdd) el.pTrimAdd.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); playTrimAddSeg(); });
if (el.pTrimDel) el.pTrimDel.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); playTrimDelSeg(); });
if (el.pTrimPrev) el.pTrimPrev.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); playTrimStepSeg(-1); });
if (el.pTrimNext) el.pTrimNext.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); playTrimStepSeg(1); });
bindPlayTrimHandle(el.pTrimA, 'a');
bindPlayTrimHandle(el.pTrimB, 'b');

/* 进度条：拖动时画面当场跟着变（暂停 → 合并式 seek → 松手恢复）；图文时间线也一起跟手 */
let dragging = false;
let playScrub = null;
function playSeekAt(e) {
  const r = el.pTrack.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
}
// 进度条悬浮小图：视频抽帧；图文/轮播按段给原图或视频帧
function playHoverInfo(p) {
  if (imgTL && imgTL.imgs && imgTL.imgs.length) {
    const total = imgTotalMs() || 1;
    const pos = Math.max(0, Math.min(total - 1, p * total));
    const at = imgAt(pos);
    const x = imgTL.imgs[at.k] || {};
    const lab = clock(pos / 1000);
    if (x.video) return { kind: 'video', src: x.url, t: Math.max(0, at.t / 1000), label: lab };
    return { kind: 'img', src: x.url, label: lab };
  }
  const v = el.video;
  const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
  if (!dur || v.hidden) return null;
  let tt = p * dur;
  if (PLAY_TRIM.active && PLAY_TRIM.has && PLAY_TRIM.dur > 0) {
    const segs = PLAY_TRIM.segs || [];
    if (segs.length) tt = trimClampTime(segs, tt);
  }
  const it = curItem();
  const src = v.currentSrc || v.src || (it && it.id ? ('/media/' + encodeURIComponent(it.id)) : '');
  if (!src) return null;
  return { kind: 'video', src, t: tt, label: clock(tt) };
}
function playScrubStart() {
  if (playScrub) return;
  if (imgTL) {
    const tl = imgTL;
    playScrub = { album: true, was: !!tl.playing };
    tl.playing = false;
    tl.last = 0;
    el.pImg.classList.add('paused');
    try { el.pAudio.pause(); } catch (e) {}
    const cv = imgVideoAt(tl.i);
    if (cv) { try { cv.pause(); } catch (e) {} }
    return;
  }
  const v = el.video;
  const was = !v.paused;
  if (was) { try { v.pause(); } catch (e) {} }
  playScrub = { album: false, was, seeker: coalescedSeeker(v, v.duration || 0) };
}
function playScrubMove(p) {
  const s = playScrub;
  if (!s) return;
  if (s.album) { imgSeekPc(p); return; }
  const v = el.video;
  const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
  if (!dur) return;
  if (PLAY_TRIM.active && PLAY_TRIM.has && PLAY_TRIM.dur > 0) {
    const segs = PLAY_TRIM.segs || [];
    if (segs.length) p = trimClampTime(segs, p * PLAY_TRIM.dur) / PLAY_TRIM.dur;
  }
  const t = p * dur;
  s.seeker.seek(t);
  if (el.fill) el.fill.style.width = Math.min(100, p * 100) + '%';
  if (el.dot) el.dot.style.left = Math.min(100, p * 100) + '%';
  if (el.tCur) el.tCur.textContent = clock(t);
}
function playScrubEnd() {
  const s = playScrub;
  playScrub = null;
  if (!s) return;
  if (s.album) {
    const tl = imgTL;
    if (!tl) return;
    tl.playing = s.was;
    tl.last = 0;
    tl.hold = performance.now() + 400;
    el.pImg.classList.toggle('paused', !s.was);
    if (s.was) {
      try { const pr = el.pAudio.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
      const v = imgVideoAt(tl.i);
      if (v) {
        try { v.currentTime = tl.t / 1000; } catch (e) {}
        try { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
      }
      if (!tl.raf) tl.raf = requestAnimationFrame(imgTick);
    }
    paintImgBar();
    return;
  }
  s.seeker.finish();
  if (s.was) { try { const pr = el.video.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {} }
}
el.pTrack.addEventListener('pointerdown', (e) => {
  if (typeof e.button === 'number' && e.button !== 0) return;
  dragging = true;
  el.pTrack.classList.add('dragging');
  el.pTrack.setPointerCapture(e.pointerId);
  hovThumbHide();
  playScrubStart();
  playScrubMove(playSeekAt(e));
});
el.pTrack.addEventListener('pointermove', (e) => {
  const r = el.pTrack.getBoundingClientRect();
  const p = Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1);
  el.tip.style.left = p * 100 + '%';
  el.tip.textContent = clock((imgTL ? imgTotalMs() / 1000 : (el.video.duration || 0)) * p);
  if (dragging) playScrubMove(p);
});
['pointerup', 'pointercancel'].forEach((ev) =>
  el.pTrack.addEventListener(ev, () => {
    if (!dragging) return;
    dragging = false;
    el.pTrack.classList.remove('dragging');
    playScrubEnd();
  }));
bindBarHover(el.pTrack, playHoverInfo, () => dragging || !!(PLAY_TRIM && PLAY_TRIM.dragging));

/* 滚轮 / 键盘 */
let wheelAcc = 0, wheelAt = 0;
el.viewPlay.addEventListener('wheel', (e) => {
  e.preventDefault();
  const now = Date.now();
  if (now - wheelAt > 240) wheelAcc = 0;
  wheelAt = now;
  wheelAcc += e.deltaY;
  if (Math.abs(wheelAcc) < 42) return;
  const dir = wheelAcc > 0 ? 1 : -1;
  wheelAcc = 0;
  const list = playListNow();
  if (dir > 0 && playIdx() < list.length - 1) showFeed(playIdx() + 1);
  else if (dir < 0 && playIdx() > 0) showFeed(playIdx() - 1);
}, { passive: false });

window.addEventListener('keydown', (e) => {
  if (document.activeElement === el.q || document.activeElement === el.mKw ||
      document.activeElement === el.pQ) {
    if (e.key === 'Escape' && document.activeElement === el.pQ) el.pQ.blur();
    return;
  }
  if (!el.modal.hidden) {
    if (e.key === 'Escape') closeModal();
    return;
  }
  // 挑素材 / 调整素材顺序弹窗：放大层没开时（开了的话 zvKey 在捕获阶段就吃掉了）Esc 直接关弹窗
  const pkBox = document.getElementById('pickModal');
  if (pkBox && !pkBox.hidden) {
    if (e.key === 'Escape') { pkBox.hidden = true; pkStopPreviews(); }
    return;
  }
  const moBox = document.getElementById('matOrdModal');
  if (moBox && !moBox.hidden) {
    if (e.key === 'Escape') { moBox.hidden = true; pkStopPreviews(); }
    return;
  }
  if (!S.playing) return;
  const k = e.key;
  if (k === 'Escape') { closePlay(); }
  else if (k === 'ArrowDown' || k === 'PageDown') { e.preventDefault(); showFeed(playIdx() + 1); }
  else if (k === 'ArrowUp' || k === 'PageUp') { e.preventDefault(); showFeed(playIdx() - 1); }
  else if (k === ' ') { e.preventDefault(); togglePlay(); }
  // 图文作品（含带视频段的）：左右键 = 上一段 / 下一段，跟画面上的 ‹ › 一致。
  // 以前这里不分图文，一律去 seek 那条**已隐藏**的主视频 —— 图文按左右键毫无反应
  // （还会弹「+5 秒」）。纯图之前看着能切，是 ‹ › 按钮把音乐 seek 过去、时间线跟着走。
  else if (k === 'ArrowRight' || k === 'ArrowLeft') {
    e.preventDefault();
    if (imgTL) {
      goImg(imgTL.i + (k === 'ArrowRight' ? 1 : -1));
      startImgAuto();
    } else if (k === 'ArrowRight') { el.video.currentTime += 5; toast('+5 秒'); }
    else { el.video.currentTime -= 5; toast('-5 秒'); }
  }
  else if (k.toLowerCase() === 'm') { el.pMute.onclick(); }
  else if (k.toLowerCase() === 'f') { toggleFull(); }
  else if (k.toLowerCase() === 'l') { el.pLike.onclick(); }
});

/* 播放页按钮 */
// 注意：直接 `onclick = closePlay` 会把 MouseEvent 当 skipBack 传进去（truthy），
// 关播放页就不 back 了 —— 必须包一层
el.pClose.onclick = () => closePlay();

/* 播放页里直接搜索：退掉播放页那条历史，落地后再进搜索页。
   以前是 replace 顶掉那条 —— 从搜索页点进视频、再搜一次，就撞出两条 #/search。 */
function playToSearch(v) {
  v = (v || '').trim();
  if (!v) return;
  // 从播放页点「搜这个号 / 标题」是精确找字，一律回关键词 —— 别被上次留下的
  // 语义态带跑（那条慢，而且按画面理解人名/标题只会更糟）
  const run = () => { el.q.value = v; el.qClear.hidden = false; goMode('search', { q: v, m: 'kw' }); };
  if (S.playing) settleBack(run);
  else run();
}

el.pQ.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  playToSearch(el.pQ.value);
});
el.pQGo.onclick = () => playToSearch(el.pQ.value);



function toggleClean() {
  S.cleaned = !S.cleaned;
  el.viewPlay.classList.toggle('cleaned', S.cleaned);
  el.pClear.classList.toggle('on', S.cleaned);   // 清屏是个开关，开着就该亮
  dmSetVisible();                                // 弹幕层跟着清屏一起隐/显
  if (S.cleaned) toast('清屏（再点一次恢复）');
}
el.pClear.onclick = toggleClean;
el.pFlower.onclick = toggleClean;

/* ══════════ 直播录屏弹幕（同目录 _弹幕.txt）：播放页叠加 + 弹幕设置 + 转码面板合成弹幕版 ══════════
   弹幕文件由油猴直播录制生成（格式：[mm:ss] 昵称：内容，一行一条）。
   · 播放页按视频时间把弹幕从右往左滚过画面（#pDm）；底部「弹幕」(#pDmOn) 打开弹幕设置面板 (#dmSet)：
     开关 / 透明度 / 区域 / 字体 / 字号 / 速度（记 localStorage.dylib_dm_set；dylib_dm_on 兼容旧开关）
   · 「合成弹幕版」在右侧「转码压缩」面板里：按原画 / 各转码分辨率分别烧录，样式吃同一套弹幕设置；
     生成的弹幕版登记进 variants，在「清晰度」菜单与转码面板列表里和转码版本一样切换/删除，
     文件名带 `_弹幕版`，扫描跳过 → 主页不会重复识别成新作品 */
const DM_LIFE = 7.5;               // 标准速度下一条弹幕滚过画面的时长（秒）
const DM_FONTS = { yahei: 'Microsoft YaHei', hei: 'SimHei', kai: 'KaiTi', song: 'SimSun' };
const DM_AREAS = {
  full: { top: 0.04, band: 0.92, name: '全屏' },
  top: { top: 0.04, band: 0.45, name: '顶部' },
  mid: { top: 0.28, band: 0.44, name: '中间' },
  bottom: { top: 0.52, band: 0.44, name: '底部' },
};
const DM_SCALES = [0.8, 1, 1.3, 1.6];
const DM_SPEEDS = [0.7, 1, 1.5, 2.2];
const DM_DEFAULT = { on: true, opacity: 90, area: 'full', font: 'yahei', scale: 1, speed: 1 };
function dmLoadSet() {
  const o = Object.assign({}, DM_DEFAULT);
  try {
    const raw = JSON.parse(localStorage.getItem('dylib_dm_set') || 'null');
    if (raw && typeof raw === 'object') {
      if (typeof raw.on === 'boolean') o.on = raw.on;
      if (isFinite(Number(raw.opacity))) o.opacity = Math.max(10, Math.min(100, Math.round(Number(raw.opacity))));
      if (DM_AREAS[raw.area]) o.area = raw.area;
      if (DM_FONTS[raw.font]) o.font = raw.font;
      if (DM_SCALES.indexOf(Number(raw.scale)) >= 0) o.scale = Number(raw.scale);
      if (DM_SPEEDS.indexOf(Number(raw.speed)) >= 0) o.speed = Number(raw.speed);
    }
    const oldOn = localStorage.getItem('dylib_dm_on');
    if (oldOn === '0' || oldOn === '1') o.on = oldOn !== '0';
  } catch (e) {}
  return o;
}
function dmSaveSet() {
  try {
    localStorage.setItem('dylib_dm_set', JSON.stringify({
      on: !!DM.on, opacity: DM.opacity, area: DM.area, font: DM.font, scale: DM.scale, speed: DM.speed,
    }));
    localStorage.setItem('dylib_dm_on', DM.on ? '1' : '0');
  } catch (e) {}
}
const DM = Object.assign(dmLoadSet(), {
  items: [], has: false, file: '', vid: '', loaded: false,
  nodes: new Map(), laneFree: [], raf: 0, lastT: -1,
});

function varLabel(res) {
  res = String(res || '');
  if (res === 'orig-dm') return '原画·弹幕版';
  const m = /^(\d{3,4})p-dm$/.exec(res);
  if (m) return m[1] + 'P·弹幕版';
  return res.toUpperCase();
}
function dmStop() {
  if (DM.raf) { try { cancelAnimationFrame(DM.raf); } catch (e) {} DM.raf = 0; }
}
function dmClearNodes() {
  if (DM.nodes && DM.nodes.size) {
    DM.nodes.forEach((n) => { try { n.el.remove(); } catch (e) {} });
    DM.nodes.clear();
  }
  DM.laneFree = [];
  DM.lastT = -1;
}
function dmSchedule() {
  if (DM.raf) return;
  try { DM.raf = requestAnimationFrame(dmTick); } catch (e) { DM.raf = 0; }
}
/* 弹幕外观（透明度 / 字体）落到弹幕层上；透明度走 CSS 变量，清屏规则（.play.cleaned .p-dm{opacity:0}）仍能盖住 */
function dmApplyLook() {
  if (!el.pDm) return;
  el.pDm.style.setProperty('--dmo', String((Number(DM.opacity) || 90) / 100));
  el.pDm.style.fontFamily = '"' + (DM_FONTS[DM.font] || DM_FONTS.yahei) + '",sans-serif';
}
function dmSetVisible() {
  const show = !!(DM.has && DM.on && !S.cleaned && S.playing && !el.video.hidden);
  if (el.pDm) el.pDm.hidden = !show;
  if (el.pDmOn) el.pDmOn.classList.toggle('on', !!DM.on);
  if (!show) { dmClearNodes(); dmStop(); return; }
  if (el.video && !el.video.paused && !el.video.ended) dmSchedule();
}
function dmSetControls(vid, isImg) {
  const show = !!(DM.has && !isImg);
  if (el.pDmOn) el.pDmOn.hidden = !show;
}
function dmResetAll() {
  dmStop();
  dmClearNodes();
  DM.vid = ''; DM.items = []; DM.has = false; DM.file = ''; DM.loaded = false;
  if (el.pDm) el.pDm.hidden = true;
  if (el.pDmOn) el.pDmOn.hidden = true;
  dmSetClose();
}
/* 换条时调用：清掉上一条的弹幕并异步加载当前视频的 _弹幕.txt */
function dmEnter(it, isImg) {
  const vid = (it && !it._ext && !isImg) ? String(it.id || '') : '';
  dmStop();
  dmClearNodes();
  DM.vid = vid; DM.items = []; DM.has = false; DM.file = ''; DM.loaded = false;
  if (el.pDm) el.pDm.hidden = true;
  dmSetControls(vid, isImg);
  if (!vid) return;
  fetch('/api/danmaku?id=' + encodeURIComponent(vid)).then((r) => r.ok ? r.json() : null).then((d) => {
    if (DM.vid !== vid) return;
    DM.loaded = true;
    if (d && d.ok && d.count) {
      DM.items = (d.items || []).filter((x) => x && typeof x.t === 'number' && x.text);
      DM.has = DM.items.length > 0;
      DM.file = d.file || '';
    }
    dmSetControls(vid, isImg);
    dmSetVisible();
    if (DM.has && !el.video.paused) dmSchedule();
  }).catch(() => {});
}
/* 第一条 t >= target 的下标（items 按时间升序） */
function dmLowerBound(arr, target) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid].t < target) lo = mid + 1; else hi = mid; }
  return lo;
}
function dmTick() {
  DM.raf = 0;
  const v = el.video;
  const layer = el.pDm;
  if (!DM.has || !DM.on || S.cleaned || !S.playing || !layer || layer.hidden) return;
  if (!v || v.hidden || v.paused || v.ended) return;      // 暂停/播完：停帧，play 事件再拉起
  const W = layer.clientWidth, H = layer.clientHeight;
  if (!W || !H) { dmSchedule(); return; }
  const cur = Number(v.currentTime) || 0;
  const life = DM_LIFE / Math.max(0.4, Number(DM.speed) || 1);
  const ar = DM_AREAS[DM.area] || DM_AREAS.full;
  // 拖进度 / 起止点循环 / 重播：时间跳变，清掉当前节点按新时间重铺
  if (DM.lastT >= 0 && (cur < DM.lastT - 0.4 || cur > DM.lastT + 1.6)) dmClearNodes();
  DM.lastT = cur;
  const items = DM.items;
  const baseFs = Math.max(14, Math.min(30, Math.round(H / 26)));
  const fs = Math.max(10, Math.round(baseFs * (Number(DM.scale) || 1)));
  const laneH = Math.max(20, Math.round(fs * 1.62));
  const topPx = Math.round(H * ar.top);
  const lanes = Math.max(1, Math.min(10, Math.floor((H * ar.band) / laneH)));
  if (DM.laneFree.length < lanes) {
    while (DM.laneFree.length < lanes) DM.laneFree.push(-1e9);
  }
  // 1) 清理过期 / 被拖回去的节点
  DM.nodes.forEach((n, idx) => {
    const it = items[idx];
    if (!it || cur > it.t + n.dur || cur < it.t - 0.05) {
      try { n.el.remove(); } catch (e) {}
      DM.nodes.delete(idx);
    }
  });
  // 2) 新进入时间窗的弹幕：建节点、挑最空的泳道（同泳道前一条滚出自身宽度前不叠上）
  const from = Math.max(0, dmLowerBound(items, cur - life - 0.3));
  for (let i = from; i < items.length; i++) {
    const it = items[i];
    if (it.t > cur) break;
    if (cur > it.t + life || DM.nodes.has(i)) continue;
    const node = document.createElement('div');
    node.className = 'dm-i';
    node.dataset.c = String(i % 5);
    node.style.fontSize = fs + 'px';
    node.textContent = it.text;
    layer.appendChild(node);
    const w = node.offsetWidth || 160;
    let lane = 0;
    for (let k = 1; k < lanes; k++) if (DM.laneFree[k] < DM.laneFree[lane]) lane = k;
    const gap = Math.max(0.7, life * (w + 70) / (W + w));
    DM.laneFree[lane] = it.t + gap;
    DM.nodes.set(i, { el: node, lane, w, dur: life });
  }
  // 3) 按视频时间算横向位置（时间驱动：暂停不动、倍速也跟得上）
  DM.nodes.forEach((n, idx) => {
    const it = items[idx];
    const x = W - (cur - it.t) / n.dur * (W + n.w);
    const y = Math.round(topPx + n.lane * laneH + laneH * 0.35);
    n.el.style.transform = 'translate3d(' + Math.round(x) + 'px,' + y + 'px,0)';
  });
  dmSchedule();
}

/* ── 弹幕设置面板：#pDmOn / #tmDmSet 弹出，改完立刻作用到播放页叠加 + 记 localStorage ── */
function dmSetSyncUI() {
  if (!el.dmSet) return;
  if (el.dmSetOn) {
    el.dmSetOn.classList.toggle('on', !!DM.on);
    el.dmSetOn.textContent = DM.on ? '开' : '关';
  }
  if (el.dmSetOp) el.dmSetOp.value = String(DM.opacity);
  if (el.dmSetOpV) el.dmSetOpV.textContent = DM.opacity + '%';
  if (el.dmSetArea) el.dmSetArea.value = DM.area;
  if (el.dmSetFont) el.dmSetFont.value = DM.font;
  if (el.dmSetScale) el.dmSetScale.value = String(DM.scale);
  if (el.dmSetSpeed) el.dmSetSpeed.value = String(DM.speed);
  if (el.pDmOn) el.pDmOn.title = '弹幕设置（当前：' + (DM.on ? '开' : '关') + '）';
}
function dmSetRefresh() {
  dmSaveSet();
  dmApplyLook();
  dmClearNodes();
  dmSetSyncUI();
  dmSetVisible();
  if (DM.has && DM.on && !el.video.paused && !S.cleaned) dmSchedule();
}
function dmSetClose() { if (el.dmSet) el.dmSet.hidden = true; }
function dmSetOpen(anchor) {
  if (!el.dmSet) return;
  dmSetSyncUI();
  el.dmSet.hidden = false;
  const w = el.dmSet.offsetWidth || 296, h = el.dmSet.offsetHeight || 280;
  const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
  let left = r ? r.left + r.width / 2 - w / 2 : (window.innerWidth - w) / 2;
  let top = r ? r.top - h - 10 : (window.innerHeight - h) / 2;
  if (top < 8) top = r ? Math.min(window.innerHeight - h - 8, r.bottom + 10) : 8;
  left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
  el.dmSet.style.left = Math.round(left) + 'px';
  el.dmSet.style.top = Math.round(Math.max(8, top)) + 'px';
}
if (el.pDmOn) {
  el.pDmOn.onclick = (e) => {
    e.stopPropagation();
    if (!el.dmSet) return;
    if (!el.dmSet.hidden) { dmSetClose(); return; }
    dmSetOpen(el.pDmOn);
  };
}
if (el.tmDmSet) {
  el.tmDmSet.onclick = (e) => {
    e.stopPropagation();
    if (!el.dmSet) return;
    if (!el.dmSet.hidden) { dmSetClose(); return; }
    dmSetOpen(el.tmDmSet);
  };
}
if (el.dmSet) {
  el.dmSet.addEventListener('click', (e) => e.stopPropagation());
  if (el.dmSetX) el.dmSetX.onclick = dmSetClose;
  if (el.dmSetOn) el.dmSetOn.onclick = () => { DM.on = !DM.on; dmSetRefresh(); };
  if (el.dmSetOp) {
    el.dmSetOp.oninput = () => {
      DM.opacity = Math.max(10, Math.min(100, Number(el.dmSetOp.value) || 90));
      dmSetRefresh();
    };
  }
  if (el.dmSetArea) el.dmSetArea.onchange = () => {
    if (DM_AREAS[el.dmSetArea.value]) DM.area = el.dmSetArea.value;
    dmSetRefresh();
  };
  if (el.dmSetFont) el.dmSetFont.onchange = () => {
    if (DM_FONTS[el.dmSetFont.value]) DM.font = el.dmSetFont.value;
    dmSetRefresh();
  };
  if (el.dmSetScale) el.dmSetScale.onchange = () => { DM.scale = Number(el.dmSetScale.value) || 1; dmSetRefresh(); };
  if (el.dmSetSpeed) el.dmSetSpeed.onchange = () => { DM.speed = Number(el.dmSetSpeed.value) || 1; dmSetRefresh(); };
}
el.video.addEventListener('play', () => {
  if (DM.has && DM.on && !S.cleaned) { dmSetVisible(); dmSchedule(); }
});
el.video.addEventListener('pause', () => { dmClearNodes(); dmStop(); });
el.video.addEventListener('seeking', () => { dmClearNodes(); });
el.video.addEventListener('seeked', () => {
  if (DM.has && DM.on && !el.video.paused && !S.cleaned) dmSchedule();
});

/* ── 合成弹幕版（转码压缩面板内）：按原画 / 各转码分辨率分别合成，样式吃上面的弹幕设置 ── */
function dmSettingsForPost() {
  return { opacity: DM.opacity, area: DM.area, font: DM.font, scale: DM.scale, speed: DM.speed };
}
function trDmSources() {
  const d = TR.data;
  if (!d) return [];
  const src = d.src || {};
  const out = [{ key: 'orig-dm', label: '原画', w: src.w || 0, h: src.h || 0 }];
  (d.items || []).filter((x) => x && x.kind !== 'dm').forEach((x) => {
    out.push({ key: x.res + '-dm', label: x.label || String(x.res || '').toUpperCase(), w: x.w || 0, h: x.h || 0 });
  });
  return out;
}
function trRenderDm() {
  const d = TR.data;
  if (!d) return;
  const dm = TR.dm;
  if (el.tmDmInfo) {
    if (!dm) el.tmDmInfo.textContent = '读取弹幕…';
    else if (dm.has) el.tmDmInfo.textContent = '弹幕文件：' + (dm.file || '') + '（' + (dm.count || 0) + ' 条）';
    else el.tmDmInfo.textContent = '这个视频没有弹幕文件（同目录没有 _弹幕.txt）';
  }
  if (!el.tmDmList) return;
  if (!dm || !dm.has) {
    el.tmDmList.innerHTML = '<div class="tm-empty">只有同目录存在 &lt;视频同名&gt;_弹幕.txt（直播录屏勾了「录制弹幕」）才能合成弹幕版。</div>';
    return;
  }
  const done = {};
  (d.items || []).forEach((x) => { if (x && x.kind === 'dm') done[x.res] = x; });
  const srcs = trDmSources();
  el.tmDmList.innerHTML = srcs.map((s) => {
    const it = done[s.key];
    const run = TR.dmJobs[s.key];
    const busy = run != null;
    const sz = (s.w && s.h) ? (s.w + '×' + s.h) : '';
    let stat = '';
    if (busy) stat = '<span class="tm-note">合成中 ' + Math.round(Number(run) || 0) + '%</span>';
    else if (it) stat = '<span class="tm-note">已生成 · ' + esc(fmtBytes(it.size || 0)) + '</span>';
    else stat = '未生成';
    const btn = busy
      ? '<button data-dkey="' + esc(s.key) + '" data-dact="make" disabled>合成中…</button>'
      : '<button data-dkey="' + esc(s.key) + '" data-dact="make">' + (it ? '重新合成' : '合成弹幕版') + '</button>';
    return '<div class="tm-dm-row" data-dkey="' + esc(s.key) + '">' +
      '<span class="tm-r">' + esc(s.label) + '</span>' +
      '<span class="tm-i">' + esc(sz) + (sz ? ' · ' : '') + stat + '</span>' + btn + '</div>';
  }).join('');
  el.tmDmList.querySelectorAll('button[data-dact="make"]').forEach((b) => {
    b.onclick = () => {
      if (b.disabled) return;
      const key = b.dataset.dkey;
      const s = srcs.find((x) => x.key === key) || { label: varLabel(key) };
      dmCompose(key, s.label);
    };
  });
}
function trDmResume() {
  const vid = TR.vid, d = TR.data;
  if (!vid || !d) return;
  const keys = ['orig-dm'].concat((d.items || []).filter((x) => x && x.kind !== 'dm').map((x) => x.res + '-dm'));
  keys.forEach((key) => {
    api('/api/danmaku/export?id=' + encodeURIComponent(vid) + '&res=' + encodeURIComponent(key))
      .then((s) => {
        if (TR.vid !== vid) return;
        if (s && s.ok && s.state === 'running') {
          TR.dmJobs[key] = Number(s.pct) || 0;
          trRenderDm();
          trDmPoll(key);
        }
      }).catch(() => {});
  });
}
async function dmCompose(key, label) {
  const vid = TR.vid;
  if (!vid || !TR.data) return;
  if (!TR.dm || !TR.dm.has) return toast('这个视频没有弹幕文件（同目录 _弹幕.txt）', 2500);
  if (TR.dmJobs[key] != null) return toast('这一档弹幕版正在合成中…', 2000);
  const src = trDmSources().find((x) => x.key === key) || { w: 0, h: 0 };
  const ok = await askConfirm({
    title: '合成弹幕版 · ' + label,
    text: '按当前「弹幕设置」把弹幕烧进 ' + label + ' 画面，生成「' + label + '·弹幕版」：\n\n' +
      '· 弹幕文件：' + (TR.dm.file || '') + '（' + (TR.dm.count || 0) + ' 条）\n' +
      '· 目标画面：' + label + (src.w && src.h ? '（' + src.w + '×' + src.h + '）' : '') + '\n' +
      '· 当前样式：透明度 ' + DM.opacity + '% · ' + (DM_AREAS[DM.area] || DM_AREAS.full).name +
      ' · ' + (el.dmSetFont ? el.dmSetFont.options[el.dmSetFont.selectedIndex].text : DM.font) +
      ' · 字号 ×' + DM.scale + ' · 速度 ×' + DM.speed + '\n\n' +
      '合成要按视频时长重新编码，视频多长大概就要处理多久；原视频/转码版本保留，弹幕版生成后在「清晰度」菜单切换。',
    ok: '开始合成', danger: false,
  });
  if (!ok) return;
  TR.dmJobs[key] = 0;
  trRenderDm();
  try {
    const d = await post('/api/danmaku/export', { id: vid, res: key, settings: dmSettingsForPost() });
    if (!d || !d.ok) throw new Error((d && d.error) || '启动合成失败');
    trDmPoll(key);
  } catch (e) {
    delete TR.dmJobs[key];
    trRenderDm();
    toast(String((e && e.message) || e), 4000);
  }
}
function trDmPoll(key) {
  const vid = TR.vid;
  const step = () => {
    if (TR.vid !== vid) return;
    api('/api/danmaku/export?id=' + encodeURIComponent(vid) + '&res=' + encodeURIComponent(key)).then((d) => {
      if (TR.vid !== vid) return;
      if (!d || !d.ok) { delete TR.dmJobs[key]; trRenderDm(); return; }
      if (d.state === 'running') {
        TR.dmJobs[key] = Math.round(Number(d.pct) || 0);
        trRenderDm();
        setTimeout(step, 900);
        return;
      }
      delete TR.dmJobs[key];
      if (d.state === 'done') {
        toast('弹幕版已生成：' + (d.name || varLabel(key)), 5000);
        trLoad();
      } else if (d.state === 'error') {
        toast('弹幕合成失败：' + (d.error || ''), 5000);
        trRenderDm();
      } else {
        trRenderDm();
      }
    }).catch(() => {
      if (TR.vid === vid && TR.dmJobs[key] != null) setTimeout(step, 2000);
    });
  };
  step();
}
dmApplyLook();
dmSetSyncUI();

/* ══════════ 转码压缩 / 弹幕版（多分辨率 + 弹幕版版本） ══════════
   本地视频（普通视频 / 直播录屏）在右侧「转码压缩」(#pTrans) 面板里：
   · 转码压缩：生成 720P/480P… 等更低分辨率版本（`xxx_转码480p.mp4`，原视频同目录）
   · 合成弹幕版：按原画 / 各转码分辨率分别把弹幕烧进画面（`xxx_弹幕版.mp4` / `xxx_转码480p_弹幕版.mp4`），
     弹幕样式取「弹幕设置」面板（透明度/区域/字体/字号/速度）
   · 所有版本都登记在 variants 表：播放页「清晰度」(底部 #pQuality 菜单) 与面板列表里像转码版本一样切换/删除；
     文件带 `_转码`/`_弹幕版` 字段，扫描跳过，主页不会重复识别成新作品 */
let localSeekPending = null;
const TR = { vid: '', data: null, poll: 0, jobRes: '', modalOpen: false, dm: null, dmJobs: {}, dmChecked: false };

function localResLabel(it, res) {
  res = String(res || '');
  if (!res) return '原画';
  const v = (it && it._varItems || []).find((x) => x && x.res === res);
  if (v && v.label) return v.label;
  return varLabel(res);
}

function syncLocalResLabel(it) {
  if (!el.qTxt) return;
  if (it && it._ext) { el.qTxt.textContent = it._q || '智能'; return; }
  const r = it && it._localRes;
  el.qTxt.textContent = r ? localResLabel(it, r) : '原画';
  if (el.pQuality) el.pQuality.title = '清晰度 / 分辨率版本（本地视频：原画 / 转码版本 / 弹幕版）';
}
/* 播放页文件信息（文件名 / 路径 / 大小）跟着当前播放版本走：切到 480p 转码版就显示
   转码文件的名字、路径和大小（如 920KB），切回原画恢复原文件的。 */
function syncLocalResInfo(it) {
  if (!it || it._ext) return;
  const r = it._localRes || '';
  let fn = it.name || '', fpath = it.path || '', size = Number(it.size) || 0;
  if (r) {
    const v = (it._varItems || []).find((x) => x && x.res === r);
    if (v) {
      fn = v.name || fn;
      fpath = v.path || fpath;
      size = Number(v.size) || size;
    }
  }
  const fsize = fmtBytes(size);
  if (el.pFpath) el.pFpath.textContent = fn;
  if (el.pFname) {
    el.pFname.dataset.path = fpath;
    el.pFname.title = (fpath || fn) + (fsize ? '\n' + size + ' 字节' : '');
    el.pFname.classList.toggle('show', !!fn || !!fsize);
  }
  if (el.pSize) {
    el.pSize.textContent = fsize ? fsize + (fn ? ' | ' : '') : '';
    el.pSize.hidden = !fsize;
  }
  syncLocalResLabel(it);
}
/* 当前播放的是转码版本、但还没有版本列表（大小/名字）时拉一次 /api/variants 补上 */
function ensureVarItems(it) {
  if (!it || it._ext || !it._localRes || it._varItems) return;
  const vid = String(it.id || '');
  api('/api/variants?id=' + encodeURIComponent(vid)).then((d) => {
    if (!d || !d.ok) return;
    it._varItems = d.items || [];
    if (curItem() === it) syncLocalResInfo(it);
  }).catch(() => {});
}
function applyLocalRes(it, res, quiet) {
  if (!it || it._ext) return;
  res = res || '';
  if ((it._localRes || '') === res) { syncLocalResInfo(it); return; }
  const v = el.video;
  if (v.hidden) { it._localRes = res; syncLocalResInfo(it); ensureVarItems(it); return; }
  const t = (isFinite(v.currentTime) && v.currentTime > 0) ? v.currentTime : 0;
  const wasPaused = v.paused;
  it._localRes = res;
  localSeekPending = { id: String(it.id || ''), t };
  v.src = res
    ? ('/variant/' + encodeURIComponent(String(it.id)) + '/' + encodeURIComponent(res) + '.mp4')
    : ('/media/' + it.id);
  v.load();
  syncLocalResInfo(it);
  ensureVarItems(it);
  if (!wasPaused) { try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
  if (!quiet) toast(res ? ('已切换到 ' + varLabel(res) + ' 版本') : '已切换到原画', 1500);
}

function trOpen() {
  const it = curItem();
  if (!it || !it.id || it._ext) return;
  if (it.album && (it.album.files || []).length) return toast('图文作品不支持转码压缩', 2500);
  TR.vid = String(it.id);
  TR.data = null;
  TR.jobRes = '';
  TR.modalOpen = true;
  TR.lastNote = '';
  TR.dm = null;
  TR.dmJobs = {};
  TR.dmChecked = false;
  if (el.transModal) el.transModal.hidden = false;
  if (el.tmSrc) el.tmSrc.textContent = '读取视频信息…';
  if (el.tmTargets) el.tmTargets.innerHTML = '';
  if (el.tmList) el.tmList.innerHTML = '';
  if (el.tmNote) el.tmNote.textContent = '';
  if (el.tmDmInfo) el.tmDmInfo.textContent = '读取弹幕…';
  if (el.tmDmList) el.tmDmList.innerHTML = '<div class="tm-empty">读取弹幕…</div>';
  trLoad();
}
function trClose() {
  TR.modalOpen = false;
  dmSetClose();
  if (el.transModal) el.transModal.hidden = true;
  if (TR.poll) { clearTimeout(TR.poll); TR.poll = 0; }
}
function trLoad() {
  const vid = TR.vid;
  if (!vid) return;
  api('/api/danmaku?id=' + encodeURIComponent(vid)).then((d) => {
    if (TR.vid !== vid) return;
    TR.dm = (d && d.ok) ? d : { has: false, count: 0, file: '', items: [] };
    trRenderDm();
  }).catch(() => {
    if (TR.vid !== vid) return;
    TR.dm = { has: false, count: 0, file: '', items: [] };
    trRenderDm();
  });
  api('/api/variants?id=' + encodeURIComponent(vid)).then((d) => {
    if (TR.vid !== vid) return;
    if (!d || !d.ok) {
      if (el.tmSrc) el.tmSrc.textContent = (d && d.error) || '读取失败';
      if (el.tmTargets) el.tmTargets.innerHTML = '';
      if (el.tmList) el.tmList.innerHTML = '';
      if (el.tmDmList) el.tmDmList.innerHTML = '';
      return;
    }
    TR.data = d;
    {
      const it0 = curItem();
      if (it0 && String(it0.id) === vid) {
        it0._varItems = d.items || [];
        syncLocalResInfo(it0);
      }
    }
    trRender();
    trRenderDm();
    // 面板重开时如果这档还在转，接着轮询
    if (!TR.jobRes && !TR.poll) trResumeRunning();
    if (!TR.dmChecked) { TR.dmChecked = true; trDmResume(); }
  }).catch((e) => {
    if (TR.vid !== vid) return;
    if (el.tmSrc) el.tmSrc.textContent = String((e && e.message) || e);
  });
}
function trResumeRunning() {
  const d = TR.data;
  if (!d || !(d.targets || []).length) return;
  const vid = TR.vid;
  const have = new Set((d.items || []).map((x) => x.res));
  const todo = (d.targets || []).map((t) => t.res).filter((r) => !have.has(r));
  let i = 0;
  const next = () => {
    if (i >= todo.length || TR.vid !== vid || TR.jobRes) return;
    const res = todo[i++];
    api('/api/transcode?id=' + encodeURIComponent(vid) + '&res=' + encodeURIComponent(res)).then((s) => {
      if (TR.vid !== vid || TR.jobRes) return;
      if (s && s.ok && s.state === 'running') {
        TR.jobRes = res;
        if (el.tmNote) el.tmNote.textContent = '转码 ' + res.toUpperCase() + ' 中 ' + Math.round(Number(s.pct) || 0) + '%…';
        trRender();
        trPoll();
      } else next();
    }).catch(() => {});
  };
  next();
}
function trRender() {
  const d = TR.data;
  if (!d) return;
  const it = curItem();
  const curR = (it && String(it.id) === TR.vid) ? (it._localRes || '') : '';
  const src = d.src || {};
  if (el.tmSrc) {
    el.tmSrc.innerHTML = '原视频：<b>' + esc(String(src.w || '?') + '×' + String(src.h || '?')) + '</b> · ' +
      esc(fmtBytes(src.size || 0)) + ' · ' + esc(clock(src.dur || 0));
  }
  const have = new Set((d.items || []).map((x) => x.res));
  if (el.tmTargets) {
    const tg = d.targets || [];
    if (!tg.length) {
      el.tmTargets.innerHTML = '<div class="tm-empty">这个视频分辨率已经很小，没有更低的档位可转</div>';
    } else {
      el.tmTargets.innerHTML = tg.map((t) => {
        const running = TR.jobRes === t.res;
        const tag = have.has(t.res) ? '已生成 · 重新转码' : (running ? '转码中…' : '生成');
        return '<button class="tm-tg" data-tres="' + esc(t.res) + '"' + (running ? ' disabled' : '') + '>' +
          esc(t.label || String(t.res).toUpperCase()) + '<small>' + esc(tag) + '</small></button>';
      }).join('');
      el.tmTargets.querySelectorAll('button[data-tres]').forEach((b) => {
        b.onclick = () => trStart(b.dataset.tres);
      });
    }
  }
  if (el.tmList) {
    const items = d.items || [];
    if (!items.length) {
      el.tmList.innerHTML = '<div class="tm-empty">还没有转码/弹幕版。选上面一档开始转码，或在「弹幕版」里合成；完成后可以在这里切换播放或删除。</div>';
    } else {
      el.tmList.innerHTML = items.map((v) => {
        const lab = v.label || varLabel(v.res);
        const isCur = curR === v.res;
        const info = (v.w && v.h ? v.w + '×' + v.h + ' · ' : '') + fmtBytes(v.size || 0);
        return '<div class="tm-row' + (isCur ? ' cur' : '') + '" data-tres="' + esc(v.res) + '">' +
          '<span class="tm-r">' + esc(lab) + '</span>' +
          '<span class="tm-i">' + esc(info) + (isCur ? '<span class="tm-note">正在播放</span>' : '') + '</span>' +
          '<button data-act="use"' + (isCur ? ' disabled' : '') + '>' + (isCur ? '当前' : '播放此版本') + '</button>' +
          '<button data-act="del" class="del">删除</button></div>';
      }).join('');
      el.tmList.querySelectorAll('.tm-row').forEach((row) => {
        const res = row.dataset.tres;
        const bu = row.querySelector('[data-act="use"]');
        if (bu) bu.onclick = () => {
          const it2 = curItem();
          if (it2) { applyLocalRes(it2, res); trRender(); }
        };
        const bd = row.querySelector('[data-act="del"]');
        if (bd) bd.onclick = () => trDel(res);
      });
    }
  }
}
async function trStart(res) {
  if (!TR.vid || TR.jobRes) return toast('正在转码中，请稍等', 2000);
  const label = String(res).toUpperCase();
  const ok = await askConfirm({
    title: '转码压缩 ' + label,
    text: '把当前视频转码压缩成 ' + label + ' 版本（H.264 CRF 23）。\n' +
      '生成后单独存放（不改动原视频），播放时可随时切换；不想要了也能单独删除这一档。\n\n' +
      '转码需要重新编码，视频多长大概就要处理多久。现在开始？',
    ok: '开始转码', danger: false,
  });
  if (!ok) return;
  TR.jobRes = res;
  if (el.tmNote) el.tmNote.textContent = '准备转码 ' + label + '…';
  trRender();
  try {
    const d = await post('/api/transcode', { id: TR.vid, res: res });
    if (!d || !d.ok) throw new Error((d && d.error) || '启动转码失败');
    trPoll();
  } catch (e) {
    TR.jobRes = '';
    if (el.tmNote) el.tmNote.textContent = '';
    trRender();
    toast(String((e && e.message) || e), 4000);
  }
}
function trPoll() {
  clearTimeout(TR.poll);
  TR.poll = 0;
  const vid = TR.vid, res = TR.jobRes;
  if (!vid || !res) return;
  const step = () => {
    TR.poll = 0;
    api('/api/transcode?id=' + encodeURIComponent(vid) + '&res=' + encodeURIComponent(res)).then((d) => {
      if (TR.vid !== vid || TR.jobRes !== res) return;
      if (!d || !d.ok) { TR.jobRes = ''; if (el.tmNote) el.tmNote.textContent = ''; trRender(); return; }
      if (d.state === 'running') {
        if (el.tmNote) el.tmNote.textContent = '转码 ' + res.toUpperCase() + ' 中 ' + Math.round(Number(d.pct) || 0) + '%…';
        TR.poll = setTimeout(step, 1000);
        return;
      }
      TR.jobRes = '';
      if (d.state === 'done') {
        if (el.tmNote) el.tmNote.textContent = '已生成 ' + res.toUpperCase();
        toast('转码完成：' + res.toUpperCase() + ' 版本已生成', 4000);
        trLoad();
      } else if (d.state === 'error') {
        if (el.tmNote) el.tmNote.textContent = '';
        toast('转码失败：' + (d.error || ''), 5000);
        trRender();
      } else {
        if (el.tmNote) el.tmNote.textContent = '';
        trRender();
      }
    }).catch(() => {
      if (TR.vid === vid && TR.jobRes === res) TR.poll = setTimeout(step, 2000);
    });
  };
  step();
}
async function trDel(res) {
  const label = varLabel(res);
  const isDm = String(res || '').endsWith('-dm');
  const ok = await askConfirm({
    title: '删除 ' + label + ' 版本',
    text: '删除这个视频的 ' + label + (isDm ? ' 弹幕版？' : ' 转码版本？') + '\n只删这一档的文件（进回收站，可还原），原视频和其他版本不受影响。',
    ok: '删除', danger: true,
  });
  if (!ok) return;
  const vid = TR.vid;
  try {
    const d = await post('/api/variant/del', { id: vid, res: res });
    if (!d || !d.ok) throw new Error((d && d.error) || '删除失败');
    const it = curItem();
    if (it && String(it.id) === vid) {
      if (Array.isArray(it._varItems)) it._varItems = it._varItems.filter((x) => x && x.res !== res);
      if (it._localRes === res) applyLocalRes(it, '', true);
      else syncLocalResInfo(it);
    }
    toast('已删除 ' + label + ' 版本', 2500);
    if (TR.vid === vid) trLoad();
  } catch (e) {
    toast(String((e && e.message) || e), 4000);
  }
}
if (el.pTrans) el.pTrans.onclick = trOpen;
if (el.transModal) {
  $$('[data-tmclose]', el.transModal).forEach((b) => { b.onclick = trClose; });
}

/* 播放页点头像：toggle 侧栏（再点一次收起）。开侧栏时播放区缩窄、控件照常用。
   点昵称（@名字）：直接进作者主页；从搜索结果等列表点进来的视频，进主页后会定位到这一条。 */
el.pAuthor.onclick = () => {
  if (el.authorDrawer && !el.authorDrawer.hidden) { closeAuthorDrawer(); return; }
  const it = curItem();
  if (it && it.author) openAuthorDrawer(it.author);
};
if (el.pNick) {
  el.pNick.onclick = (e) => {
    e.stopPropagation();
    const it = curItem();
    if (!it || !it.author) return;
    goAuthor(it.author, false, (!it._ext && !it._dy && it.id) ? String(it.id) : '');
  };
}
el.pFollow.onclick = (e) => {
  if (e && e.stopPropagation) e.stopPropagation();
  const it = curItem();
  if (!it || !it.author) return;
  toggleFollow(it.author);
};

/* 关注 / 点赞 / 收藏 都是本地的，写进库，重启还在 */
function toggleFollow(author) {
  const it = S.list.find((x) => x.author === author) || curItem() || {};
  const on = !it.followed;
  S.list.forEach((x) => { if (x.author === author) x.followed = on; });
  if (!S.list.some((x) => x.author === author) && curItem()) {
    curItem().followed = on;
  }
  el.pFollow.classList.toggle('on', on);
  el.pFollow.textContent = on ? '✓' : '+';
  /* 作者页头部那个大按钮跟着变（on 类=未关注红底，off 类=已关注白底） */
  const hf = document.querySelector('#ahFollow');
  if (hf) {
    hf.classList.toggle('off', on);
    hf.classList.toggle('on', !on);
    hf.querySelector('span').textContent = on ? '已关注' : '关注';
  }
  /* 「我的-关注」缓存同步 */
  const fi = S.follow.findIndex((x) => x.author === author);
  if (on && fi < 0) {
    S.follow.unshift({ author, ...it });
  } else if (!on && fi >= 0) {
    S.follow.splice(fi, 1);
  }
  post('/api/follow', { author, on }).catch(() => {});
  toast(on ? '已关注 ' + showName(it) : '已取消关注');
  loadStats();
}

/* 给 /api/like、/api/fav 的快照：点标记那一刻手上的全部信息（不再回头请求抖音） */
/* 点赞/收藏时存快照：展示信息 + 真实播放地址（点赞那一刻顺手存，之后点开直接播，
   不再去抖音拉列表）。地址统一转成本地代理路径，抖音 CDN 认 Referer，直连会 403。 */
function markProxy(u, kind) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (s.startsWith('/dyvid') || s.startsWith('/dyimg')) return s;
  if (!s.startsWith('http')) return '';
  return '/' + kind + '?u=' + encodeURIComponent(s);
}
function markInfo(it) {
  if (!it || !it._ext) return null;
  return {
    desc: it.title || it.name || '',
    nickname: it.nickname || '',
    author: it.author || '',
    author_key: it.author || '',      // 本地作者键：点作者能进本地主页
    avatar: it.avatar || '',
    sec_uid: it.sec_uid || '',
    cover: it.cover || '',            // 代理后的封面（列表直接用）
    raw_cover: it._rawCover || '',    // 原图床地址
    digg: it._digg || 0,
    digged: it._digged ? 1 : 0,       // 点赞那一刻的抖音线上状态（快照里留着，列表能亮红心）
    at: it.mtime || 0,
    url: it._url || '',
    // 播放地址：视频直链 / 图文每一项 / 背景音乐
    // 图文素材在播放器里已归一成 {url, video, dur, cover}（见 normImgs），照样存
    src: markProxy(it._src, 'dyvid'),
    imgs: normImgs(it).map((x) => Object.assign({}, x, {
      url: markProxy(x.url, x.video ? 'dyvid' : 'dyimg'),
      cover: markProxy(x.cover, 'dyimg'),
    })).filter((x) => x.url),
    music: markProxy(it._music, 'dyvid'),
    music_title: it._musicTitle || '',
  };
}

/* 点赞/收藏数字变了：重取 /api/me，页签上的本地/抖音两笔数跟着更新 */
async function refreshMeData() {
  try { S.meData = await api('/api/me'); } catch (e) { return; }
  const d = S.meData || {};
  S.markTotals.liked = { local: d.liked || 0, dy: d.liked_dy || 0 };
  S.markTotals.fav = { local: d.fav || 0, dy: d.fav_dy || 0 };
  if (S.page === 'grid' && (S.mode === 'me' || S.mode === 'liked' || S.mode === 'fav')) {
    renderGrid();
  }
}

/* 收藏夹（归档夹）列表：收藏页顶部那排 chips 和播放页菜单都用它 */
async function loadCollections() {
  try {
    const d = await api('/api/collections');
    S.collections = d.items || [];
    S.collUnfiled = d.unfiled || { local: 0, dy: 0 };
  } catch (e) {
    S.collections = [];
  }
}

/* 收藏页 / 我的-收藏 的收藏夹 chips（选中即筛选，双击改名，× 删除） */
function collChipsHTML(scope) {
  const sel = S.collSel[scope] || '';
  const cnt = (c) => (scope === 'dy' ? (c.n_dy || 0) : (c.n_local || 0));
  const total = scope === 'dy' ? (S.markTotals.fav.dy || 0) : (S.markTotals.fav.local || 0);
  const unf = scope === 'dy' ? (S.collUnfiled.dy || 0) : (S.collUnfiled.local || 0);
  const chips = [
    `<button class="coll-chip ${sel === '' ? 'on' : ''}" data-coll="">全部<b>${total}</b></button>`,
    `<button class="coll-chip ${sel === '0' ? 'on' : ''}" data-coll="0">未分类<b>${unf}</b></button>`,
  ];
  for (const c of S.collections) {
    const on = String(sel) === String(c.id);
    chips.push(`<button class="coll-chip ${on ? 'on' : ''}" data-coll="${c.id}" title="双击改名">` +
      `${esc(c.name)}<b>${cnt(c)}</b><i class="cc-x" data-del="${c.id}" title="删除这个收藏夹">×</i></button>`);
  }
  chips.push('<button class="coll-chip cc-new" data-coll="new">＋ 新建收藏夹</button>');
  return `<div class="coll-chips">${chips.join('')}</div>`;
}

function bindCollChips(root) {
  const box = $('.coll-chips', root || el.gridHead);
  if (!box) return;
  const tab = S.mode === 'me' ? S.meTab : S.mode;
  const scope = tab === 'fav' ? (S.markScope.fav || 'local') : 'local';
  $$('.coll-chip', box).forEach((b) => {
    const x = $('.cc-x', b);
    if (x) {
      x.onclick = async (e) => {
        e.stopPropagation();
        const id = x.dataset.del;
        const c = S.collections.find((y) => String(y.id) === String(id));
        if (!confirm(`删除收藏夹「${c ? c.name : ''}」？里面的作品会回到「未分类」，不会取消收藏。`)) return;
        await post('/api/collections', { op: 'delete', id: Number(id) }).catch(() => {});
        if (String(S.collSel[scope]) === String(id)) S.collSel[scope] = '';
        await loadCollections();
        await loadList(true);
        renderGrid();
      };
    }
    b.ondblclick = async (e) => {
      if (b.dataset.coll === 'new') return;
      const id = b.dataset.coll;
      if (!id || id === '0') return;
      e.stopPropagation();
      const c = S.collections.find((y) => String(y.id) === String(id));
      const name = (prompt('改名', c ? c.name : '') || '').trim();
      if (!name) return;
      await post('/api/collections', { op: 'rename', id: Number(id), name }).catch(() => {});
      await loadCollections();
      await loadList(true);
      renderGrid();
    };
    b.onclick = async (e) => {
      if (e.target.closest('.cc-x')) return;
      if (b.dataset.coll === 'new') {
        const name = (prompt('新收藏夹名字') || '').trim();
        if (!name) return;
        try {
          const d = await post('/api/collections', { op: 'create', name });
          if (d.ok) {
            await loadCollections();
            S.collSel[scope] = String(d.id);
            await loadList(true);
            renderGrid();
          }
        } catch (err) { toast('建失败：' + err.message); }
        return;
      }
      S.collSel[scope] = b.dataset.coll;
      await loadList(true);
      renderGrid();
    };
  });
}

function toggleLike(silent) {
  const it = curItem();
  if (!it) return;
  // 抖音作品的这颗心是线上赞，站内不写抖音（写了也是错的），要用本地标记走「本地赞」
  if (it._ext) {
    if (!silent) toast('这颗心是抖音线上赞，只能去抖音里点；想本地记一下用「本地赞」');
    return;
  }
  toggleLocalLike(silent);
}

/* 本地赞：本地视频就是「喜欢」，抖音作品是「本地赞」——都只写本机，不碰抖音 */
function toggleLocalLike(silent) {
  const it = curItem();
  if (!it) return;
  it.liked = !it.liked;
  const btn = it._ext ? el.pLocalLike : el.pLike;
  btn.classList.toggle('on', it.liked);
  btn.classList.add('pop');
  setTimeout(() => btn.classList.remove('pop'), 340);
  // 抖音线上作品也存本地（id = dy_<作品id>），顺手存份快照：
  // 赞完去「点赞 → 抖音作品」就能看到文案/作者/点赞数（不用联网补）
  post('/api/like', { id: it.id, on: it.liked, info: markInfo(it) }).catch(() => {});
  syncDyMark(it, 'liked', it.liked);
  if (!silent) toast(it.liked ? (it._ext ? '已本地赞（只记本机）' : '已点赞')
                              : (it._ext ? '已取消本地赞' : '已取消点赞'));
  loadStats();
  refreshMeData();
}

/* 双击喜欢的红心爆闪（照抖音视频中央那颗大心，不弹 toast） */
function doLikeBurst() {
  const it = curItem();
  if (it && !it.liked) toggleLocalLike(true);
  const b = el.likeBurst;
  b.hidden = false;
  b.classList.remove('bgo');
  void b.offsetWidth; /* 重启动画 */
  b.classList.add('bgo');
  clearTimeout(doLikeBurst._t);
  doLikeBurst._t = setTimeout(() => { b.hidden = true; b.classList.remove('bgo'); }, 850);
}

/* 播放页里改的标记同步回「抖音作品」列表内存（关掉播放页卡片角标立刻是对的） */
function syncDyMark(it, key, val) {
  if (!it || !String(it.id).startsWith('dy_') || !S.dyw) return;
  const dx = (S.dyw.items || []).find((x) => 'dy_' + x.id === it.id);
  if (dx) {
    // 列表里本地标记和线上状态是两套字段：本地赞 → liked_local，收藏 → faved
    if (key === 'liked') dx.liked_local = val;
    else if (key === 'faved') dx.faved = val;
    else dx[key] = val;
  }
}

/* ── 收藏 / 收藏夹 ── */
function favBtnOf(it) {
  return (it && it._ext) ? el.pLocalFav : el.pFav;
}

function toggleFav() {
  const it = curItem();
  if (!it) return;
  it.fav = !it.fav;
  const btn = favBtnOf(it);
  btn.classList.toggle('on', it.fav);
  btn.classList.add('pop');
  setTimeout(() => btn.classList.remove('pop'), 340);
  post('/api/fav', { id: it.id, on: it.fav, info: markInfo(it) }).catch(() => {});
  syncDyMark(it, 'faved', it.fav);
  toast(it.fav ? '已收藏（点 ▾ 可归到收藏夹）' : '已取消收藏');
  loadStats();
  loadCollections();
  refreshMeData();
}

/* 收进某个收藏夹：同时保证是「已收藏」状态；collId=0 → 未分类 */
async function favToColl(collId) {
  const it = curItem();
  if (!it) return;
  if (!it.fav) {
    it.fav = true;
    post('/api/fav', { id: it.id, on: true, info: markInfo(it) }).catch(() => {});
    syncDyMark(it, 'faved', true);
  }
  post('/api/coll/set', { vid: it.id, coll_id: collId }).catch(() => {});
  const c = S.collections.find((x) => String(x.id) === String(collId));
  const btn = favBtnOf(it);
  btn.classList.add('on');
  toast(collId ? `已归到「${c ? c.name : '收藏夹'}」` : '已移出收藏夹（未分类）');
  loadStats();
  refreshMeData();
  loadCollections();
}

function closeFavMenu() { if (el.favMenu) el.favMenu.hidden = true; }

/* 点别处收掉收藏夹菜单（打开是异步的，不会把刚点的那一下算成「点别处」） */
document.addEventListener('click', (e) => {
  if (!el.favMenu || el.favMenu.hidden) return;
  if (e.target.closest('#favMenu') || e.target.closest('#pFav') || e.target.closest('#pLocalFav')) return;
  closeFavMenu();
});

async function openFavMenu(anchor) {
  if (!el.favMenu.hidden) return closeFavMenu();
  const it = curItem();
  if (!it) return;
  if (!S.collections.length) await loadCollections();
  let cur = 0;
  try { cur = (await api('/api/coll/of?vid=' + encodeURIComponent(it.id))).coll_id || 0; }
  catch (e) { cur = 0; }
  const rows = [`<div class="fm-tip">收藏到</div>`,
    `<button class="fm-item ${!cur ? 'on' : ''}" data-coll="0">
       <span>未分类</span><i>✓</i></button>`];
  for (const c of S.collections) {
    rows.push(`<button class="fm-item ${String(cur) === String(c.id) ? 'on' : ''}" data-coll="${c.id}">
      <span>${esc(c.name)}</span><i>✓</i></button>`);
  }
  rows.push(`<button class="fm-item fm-new" data-coll="new"><span>＋ 新建收藏夹…</span></button>`);
  if (it.fav) rows.push(`<button class="fm-item fm-del" data-coll="off"><span>取消收藏</span></button>`);
  el.favMenu.innerHTML = rows.join('');
  el.favMenu.hidden = false;
  // 贴在按钮左边（按钮在右侧竖排里）
  const r = (anchor || el.pFav).getBoundingClientRect();
  const h = el.favMenu.offsetHeight, w = el.favMenu.offsetWidth;
  el.favMenu.style.left = Math.max(8, r.left - w - 10) + 'px';
  el.favMenu.style.top = Math.max(8, Math.min(window.innerHeight - h - 8,
    r.top + r.height / 2 - h / 2)) + 'px';
  $$('.fm-item', el.favMenu).forEach((b) => {
    b.onclick = async () => {
      const v = b.dataset.coll;
      closeFavMenu();
      if (v === 'off') { toggleFav(); return; }
      if (v === 'new') {
        const name = (prompt('新收藏夹名字') || '').trim();
        if (!name) return;
        try {
          const d = await post('/api/collections', { op: 'create', name });
          if (d.ok) { await loadCollections(); await favToColl(d.id); }
        } catch (e) { toast('建失败：' + e.message); }
        return;
      }
      await favToColl(v === '0' ? 0 : Number(v));
    };
  });
}

el.pLike.onclick = toggleLike;
el.pFav.onclick = (e) => {
  if (e.target.closest('#favCaret')) return openFavMenu(el.pFav);
  toggleFav();
};
el.pLocalLike.onclick = () => toggleLocalLike(false);
el.pLocalFav.onclick = (e) => {
  if (e.target.closest('#favCaret2')) return openFavMenu(el.pLocalFav);
  toggleFav();
};

el.pDisc.onclick = () => toast('本地视频没有背景音乐信息');

/* 作品短码 → 19 位 id：短码就是 19 位 id 的 36 进制写法（与服务端 _b36 互逆），
   所以 1mkad9r760gju → 7708235030132196810，能直接拼出线上链接。 */
function b36ToId(s) {
  s = String(s || '').trim().toLowerCase();
  if (!/^[0-9a-z]{11,14}$/.test(s)) return '';
  let n = 0n;
  for (const ch of s) n = n * 36n + BigInt(parseInt(ch, 36));
  return n.toString();
}

/* 这条作品的线上地址：https://www.douyin.com/video/<19 位 id> */
/* 线上链接：**有主页就优先主页**（`/user/<sec_uid>?modal_id=<19位id>`，打开就是作者主页
   上弹出这条作品，顺手还能看他其它作品）；没有 sec_uid 才退 `/video/<id>`。
   短码 → 19 位 id 用 BigInt 还原（与后端 _b36 互逆）。纯字符串拼接，零请求。 */
function onlineUrlOf(it) {
  if (!it) return '';
  const ext = !!it._ext;
  const raw = ext ? String(it.id || '').replace(/^dy_/, '') : String(it.aweme || '');
  const id = /^\d{15,20}$/.test(raw) ? raw : b36ToId(raw);
  const sec = String(it.sec_uid || it._sec || '');
  if (/^MS4wLjABAAAA[\w-]{10,}$/.test(sec)) {
    return 'https://www.douyin.com/user/' + sec + (id ? '?modal_id=' + id : '');
  }
  if (id) return 'https://www.douyin.com/video/' + id;
  return ext ? (it._url || '') : '';
}

el.pShare.onclick = async () => {
  const it = curItem();
  if (!it) return;
  const online = onlineUrlOf(it);
  // 直接开线上作品页，不发任何后端请求（也就不会动点赞数）
  if (online) { window.open(online, '_blank', 'noopener'); return; }
  // 认不出作品 ID（老下载器的文件）→ 退回复制本地定位链接
  const url = location.origin + '/#v=' + it.id;
  copyText(url)
    .then(() => toast('没有作品 ID，已复制本地定位链接'))
    .catch(() => toast(url));
};

/* ───────────── 下载作品到归档目录 ─────────────
   抖音线上作品：后端拉详情 → 按配置清晰度直下（图文走 dymerge 归档）；
   本地作品：把源文件按归档规则复制一份到 下载根目录\抖音号\。 */
const DL_POLL = {};

/* 播放项里的图文素材有两种形状：接口原始 `{kind,src,cover}`（dy_posts）和
   normImgs() 归一后的 `{url,video,dur,cover}`（播放器改写并就地缓存）。
   挑素材弹窗两种都得认，**顺序就是原作品里的顺序**（后端 pick 按下标取）。 */
function pickImgs(it) {
  const raw = (it && (it._imgs || it.imgs)) || [];
  return raw.map((x) => {
    if (typeof x === 'string') return { thumb: x, video: false, src: '' };
    const isVid = !!(x && (x.video || x.kind === 'video'));
    return {
      thumb: (x && (x.cover || x.url || x.src)) || '',
      video: isVid,
      // 视频素材的可播放地址（线上走已代理的 /dyvid?u=... 或详情 url），悬停/放大层直接播
      src: isVid ? ((x && (x.url || x.src)) || '') : '',
    };
  });
}

el.pDl.onclick = () => {
  const it = curItem();
  if (!it) return;
  // 多图图文（抖音「图文」作品）：先让用户挑素材，默认全选；挑完再归档合成
  if (it._ext && pickImgs(it).length > 1) return openPick(it);
  startDownload(it);
};

/* 「删除」：本地文件进回收站 + 数据库记录清掉。
   配置页开了「删除不需要确认」就直接执行；默认仍要确认一次。
   图文会连整套素材（图/视频段/bgm）一起进回收站。

   删完**就地播下一条**，不退回列表（用户要求：方便连续删）。
   顺序很关键：先把上一条的时间点清掉（`pause` + `currentTime=0`）再摘队列，
   否则 `showFeed` 开头那次 `flushProgress` 会把上一条的进度写进下一条。 */
el.pDel.onclick = async () => {
  const it = curItem();
  if (!it || !it.id || it._ext) return;
  if (el.pDel.dataset.busy === '1') return;          // 连点保护（删除本身很快）
  const name = (it.name || '这条作品').slice(0, 40);
  const isAlbum = !!(it.album && (it.album.files || []).length);
  const tip = isAlbum
    ? `删除「${name}」？\n图文的整套素材（图片 / 视频段 / 音乐）会一起移到回收站，数据库记录一并删除。`
    : `删除「${name}」？\n本地文件会移到回收站，数据库记录一并删除。`;
  if (!DEL_NO_CONFIRM &&
      !(await askConfirm({ title: '删除这条作品', text: tip, ok: '删除', danger: true }))) return;

  const delId = String(it.id);
  const wasPlaying = S.playing;
  const navQueue = adNavOn ? adList : (S.playList || S.list);
  const at = navQueue.findIndex((x) => String(x.id) === delId);
  const pDelEm = el.pDel.querySelector('em');
  el.pDel.dataset.busy = '1';
  if (pDelEm) pDelEm.textContent = '删除中…';

  post('/api/del', { id: it.id })
    .then((d) => {
      if (!d || !d.ok) throw new Error((d && d.error) || '删除失败');
      if (d.failed && d.failed.length) console.warn('[del] 失败:', d.failed);
      const msg = d.failed && d.failed.length
        ? `已删 ${d.removed} 个文件，${d.failed.length} 个失败（见控制台）`
        : '已删除（文件进了回收站）';

      // ① 别把上一条的播放位置当成下一条的进度存进去
      try { el.video.pause(); el.video.currentTime = 0; } catch (e) {}
      // ② 从播放队列 / 网格列表里都摘掉（回列表时不留下点不开的死卡片）
      if (S.playList) S.playList = S.playList.filter((x) => String(x.id) !== delId);
      S.list = S.list.filter((x) => String(x.id) !== delId);
      if (adNavOn) {
        adList = adList.filter((x) => String(x.id) !== delId);
        adTotal = Math.max(0, adTotal - 1);
        adOffset = Math.max(0, adOffset - 1);
        if (!adList.length) { closeAuthorDrawer(); }   // 侧栏删空了，收起它
      }
      if (!S.playList) {
        // 分页 offset 是按 S.list.length 算的，删过就得补回来（见 loadList）
        S.deletedN = (S.deletedN || 0) + 1;
        if (S.total > 0) S.total = Math.max(S.list.length, S.total - 1);
      }
      loadStats();                            // 左侧「作品 N」跟着变
      if (S.page === 'grid') renderGrid();     // 网格在播放页下层，顺手刷掉死卡片

      const left = playListNow();
      if (!wasPlaying || !left.length) {
        // 就剩这一条：退出播放页回列表
        closePlay();
        toast(msg);
        return;
      }
      // ③ 就地播下一条；删的是最后一条就退到新的最后一条
      const ni = Math.min(at < 0 ? playIdx() : at, left.length - 1);
      showFeed(Math.max(ni, 0));
      toast(msg + ' · 已播下一条');
    })
    .catch((e) => toast(String(e.message || e), 3000))
    .finally(() => {
      delete el.pDel.dataset.busy;
      if (pDelEm) pDelEm.textContent = '删除';
    });
};

/* 「打开文件」：在 Windows 资源管理器里定位并选中当前作品的文件。
   路径由后端按 id 从库里查（不把路径拼在前端请求里），文件不在了会明确提示。 */
el.pOpenFolder.onclick = () => {
  const it = curItem();
  if (!it || !it.id || it._ext) return;
  post('/api/open-folder', { id: it.id })
    .then((d) => {
      if (d && d.ok) toast('已在资源管理器里打开');
      else toast((d && d.error) || '打开失败', 3000);
    })
    .catch((e) => toast(String(e.message || e), 3000));
};

/* 「归档」按钮的三个状态：归档 / 归档中 / 已归档（已归档禁用，防二次下载） */
function archLabel(it) {
  const arch = !!(it && it.archived);
  el.pDl.disabled = arch;
  el.pDl.classList.toggle('arch', arch);
  el.dlNum.textContent = arch ? '已归档' : '归档';
  el.pDl.title = arch
    ? '已经归档到「归档目录」了（按作品 id 判重，同一个作品不会存第二份）'
    : '归档到「归档目录」：文件名带发布时间和下载时的点赞数';
}

function startDownload(it, pick) {
  if (!it || !it.id) return;
  if (it.archived) return toast('这条作品已经在归档目录里了，不重复下载');
  const body = it._ext
    ? { id: String(it.id).replace(/^dy_/, ''), author: S.author || it.author || '' }
    : { local: true, id: it.id, author: it.author || '' };
  if (it._ext && !/^\d+$/.test(body.id)) return toast('这条作品没有作品 ID，下不了');
  // 图文只归档勾中的那几张（序号 0 基，后端按顺序对应作品里的原图）
  if (pick && pick.length) body.pick = pick;
  post('/api/dy/download', body)
    .then((d) => {
      if (!d || !d.ok) throw new Error((d && d.error) || '启动失败');
      toast('开始归档…');
      el.dlNum.textContent = '归档中';
      pollDl(d.id, it);
    })
    .catch((e) => toast(String(e.message || e)));
}

/* 轮询下载任务。target = **发起这次归档时的那条作品**，必须一路带着：
   用户在「归档中」滚到下一条太常见了 —— 轮询回来时 curItem() 早不是它，
   按 curItem() 标「已归档」就会把下一条标错（再点就被前端拦「已经在归档目录里了」），
   界面上的「归档中」也会写到别人头上。 */
function pollDl(tid, target) {
  clearTimeout(DL_POLL[tid]);
  const isCur = () => !!target && String((curItem() || {}).id) === String(target.id);
  DL_POLL[tid] = setTimeout(async () => {
    const d = await api('/api/dy/download?id=' + tid).catch(() => null);
    if (!d || d.state === 'none') { archLabel(curItem()); return; }
    if (d.state === 'queued') {
      if (isCur()) el.dlNum.textContent = d.queue_pos ? '排队中(' + d.queue_pos + ')' : '排队中';
      return pollDl(tid, target);
    }
    if (d.state === 'running') {
      if (isCur()) {
        const pct = d.total > 0 ? Math.min(100, Math.floor((d.bytes || 0) * 100 / d.total)) : 0;
        el.dlNum.textContent = d.total > 0 ? pct + '%'
          : (d.msg && d.msg.length > 4 ? '归档中' : (d.msg || '归档中'));
      }
      return pollDl(tid, target);
    }
    if (d.state === 'done') {
      toast('已归档 ' + (d.files || []).length + ' 个文件 → ' + (d.dir || ''));
      if (target) target.archived = true;
      if (isCur()) archLabel(target);
      // 服务端落盘后会自动增量扫描入库；前端稍等扫描完刷新列表，本地作品立刻能看见。
      // 发起时的页面记下来：这 2.5 秒里用户可能已经换页/换号，别把别人的列表刷了。
      const ctx = { mode: S.mode, author: S.author, tab: S.authorTab };
      setTimeout(async () => {
        if (S.mode !== ctx.mode) return;
        if (ctx.mode === 'author' && (S.author !== ctx.author || S.authorTab !== ctx.tab)) return;
        try {
          if (ctx.mode === 'author' && ctx.tab === 'dy') {
            // 作者页「抖音作品」的数据源是 S.dyw，不走 /api/items。这里**不重拉整列**：
            // 用户可能已经「加载更多」翻了好几页，重拉会缩回第一页。归档状态就地打上
            //（后端已 done，文件确实落盘；判重也是按作品 id，跟这里同一个口径），
            // 再回灌到正在播的队列副本，然后只重画网格。
            const gid = target ? String(target.id) : '';
            const st = S.dyw;
            if (st && st.author === ctx.author && gid) {
              (st.items || []).forEach((x) => {
                if ('dy_' + String(x.id || '') === gid) x.archived = true;
              });
            }
            syncArchToPlay();
            renderGrid();
          } else if (ctx.mode === 'rec' || ctx.mode === 'new' || ctx.mode === 'author') {
            await loadList(true);
            renderGrid();
          }
        } catch (e) {}
      }, 2500);
    } else if (d.code === 'dup') {
      // 「库里已经有了」不算失败：同一个作品 id，或同一份内容（换了作品 id 搬过来的）
      const x = d.dup || {};
      const who = x.author ? '@' + x.author + ' ' : '';
      const nm = String(x.name || '');
      const what = nm ? '《' + (nm.length > 40 ? nm.slice(0, 40) + '…' : nm) + '》' : '';
      toast('不用重复下载：' + (x.kind === 'content' ? '同内容文件已在库里' : '这个作品已在库里')
        + (who || what ? '　' + who + what : ''));
      if (target) target.archived = true;
      if (isCur()) archLabel(target);
    } else if (d.code === 'cancel') {
      toast('已取消归档：' + (d.error || '任务已撤销'));
      if (isCur()) archLabel(target || curItem());
    } else {
      toast('归档失败：' + (d.error || '未知错误'));
      if (isCur()) archLabel(target || curItem());
    }
  }, 1500);
}

/* 「抖音作品」列表重拉之后，队列里那些 item 是点开时新建的副本，archived 还是旧的。
   按 dy_<作品id> 把新状态灌回去，否则刚归档完的那条在播放页仍然显示「归档」。 */
function syncArchToPlay() {
  const items = (S.dyw && S.dyw.items) || [];
  if (!S.playList || !S.playList.length || !items.length) return;
  const m = {};
  items.forEach((x) => { m['dy_' + String(x.id || '')] = !!x.archived; });
  S.playList.forEach((x) => {
    if (Object.prototype.hasOwnProperty.call(m, x.id)) x.archived = m[x.id];
  });
  const it = curItem();
  if (it && it._ext) archLabel(it);
}

/* 多图图文：归档前挑素材。默认全选（用户口径「默认是全部」），
   取消勾选的不下载也不参与合成；文件名保留原作品里的序号（_2 / _4），
   这样同一作品换个组合再归档也不会把上一次的文件名盖成一堆 _1。 */
let pickCtx = null;

/* ───────────── 单张素材放大 ─────────────
   格子一百多像素，构图/文字看不清是常态。这里全屏看单张：
   滚轮 1x~6x、放大后拖动平移、双击 1x↔2.5x、←→ 翻页、点空白关闭。
   `onToggle(k)` 查当前是否选中，`onToggle(k,'toggle')` 切换 —— 有它才出「选中这张」。
   键盘用 capture 抢在播放页的 ←→/Esc 之前（那边会切作品、关播放页）。 */
const ZV = { list: [], k: 0, z: 1, tx: 0, ty: 0, drag: null, dragged: false,
             video: false, onToggle: null, bound: 0 };

function zvApply() {
  if (ZV.video) { el.zvImg.style.transform = ''; return; }   // 视频不参与缩放/平移
  el.zvImg.style.transform =
    'translate(' + ZV.tx + 'px,' + ZV.ty + 'px) scale(' + ZV.z + ')';
  el.zvImg.style.cursor = ZV.z > 1 ? 'grab' : 'zoom-in';
}
function zvSyncPick() {
  if (!ZV.onToggle) { el.zvPick.hidden = true; return; }
  el.zvPick.hidden = false;
  const on = !!ZV.onToggle(ZV.k);
  el.zvPick.textContent = on ? '✓ 已选中 · 点此取消' : '选中这张';
  el.zvPick.classList.toggle('on', on);
}
function zvShow(k) {
  const n = ZV.list.length;
  if (!n) return;
  ZV.k = ((k % n) + n) % n;
  const x = ZV.list[ZV.k] || {};
  const isVid = !!(x.video && x.src && el.zvVid);
  ZV.video = isVid;
  const vv = el.zvVid;
  if (vv) {
    try { vv.pause(); } catch (e) { /* 忽略 */ }
    if (isVid) {
      if (vv.dataset.src !== x.src) {
        vv.dataset.src = x.src;
        vv.src = x.src;
      } else {
        try { vv.currentTime = 0; } catch (e) { /* 忽略 */ }
      }
      vv.hidden = false;
      try { const p = vv.play(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 忽略 */ }
    } else {
      vv.hidden = true;
      vv.removeAttribute('src');
      delete vv.dataset.src;
      try { vv.load(); } catch (e) { /* 忽略 */ }
    }
  }
  if (isVid) {
    el.zvImg.hidden = true;
    el.zvImg.removeAttribute('src');
  } else {
    el.zvImg.hidden = false;
    if (x.thumb) el.zvImg.src = x.thumb; else el.zvImg.removeAttribute('src');
  }
  el.zvIdx.textContent = (ZV.k + 1) + ' / ' + n;
  el.zvKind.hidden = !x.video;
  el.zvKind.textContent = isVid ? '视频素材 · 可播放预览' : '视频素材 · 这里只是封面帧';
  el.zvPrev.hidden = n <= 1;
  el.zvNext.hidden = n <= 1;
  el.zvTip.textContent = isVid
    ? '空格 播放/暂停 · ← → 翻页 · Esc 关闭'
    : '滚轮缩放 · 放大后拖动 · 双击复位 · ← → 翻页 · Esc 关闭';
  ZV.z = 1; ZV.tx = 0; ZV.ty = 0;
  zvApply();
  zvSyncPick();
}
function zvOpen(list, start, onToggle) {
  if (!list || !list.length || !el.zoomView) return;
  ZV.list = list;
  ZV.onToggle = onToggle || null;
  el.zoomView.hidden = false;
  document.body.classList.add('zv-open');
  zvShow(start || 0);
  window.addEventListener('keydown', zvKey, true);
  zvBind();
}
function zvClose() {
  if (!el.zoomView || el.zoomView.hidden) return;
  el.zoomView.hidden = true;
  document.body.classList.remove('zv-open');
  el.zvImg.removeAttribute('src');       // 别让几 MB 的大图一直挂着
  if (el.zvVid) {
    try { el.zvVid.pause(); } catch (e) { /* 忽略 */ }
    el.zvVid.hidden = true;
    el.zvVid.removeAttribute('src');
    delete el.zvVid.dataset.src;
    try { el.zvVid.load(); } catch (e) { /* 忽略 */ }
  }
  ZV.video = false;
  window.removeEventListener('keydown', zvKey, true);
}
function zvKey(e) {
  if (!el.zoomView || el.zoomView.hidden) return;
  e.stopPropagation();                   // 别让播放页的 ←→/Esc/空格 抢走
  const k = e.key;
  if (k === 'Escape') { e.preventDefault(); zvClose(); }
  else if (k === 'ArrowLeft') { e.preventDefault(); zvShow(ZV.k - 1); }
  else if (k === 'ArrowRight') { e.preventDefault(); zvShow(ZV.k + 1); }
  else if (k === ' ') {
    e.preventDefault();
    // 视频素材：空格 播放/暂停（对应油猴放大层同一手感）
    if (ZV.video && el.zvVid && !el.zvVid.hidden) {
      try {
        if (el.zvVid.paused) { const p = el.zvVid.play(); if (p && p.catch) p.catch(() => {}); }
        else el.zvVid.pause();
      } catch (err) { /* 忽略 */ }
    }
  }
}
/* 事件只在第一次打开时绑一次（el 是启动后才填的，不能在文件顶层直接绑） */
function zvBind() {
  if (ZV.bound) return;
  ZV.bound = 1;
  const st = el.zvStage;
  el.zvClose.onclick = zvClose;
  el.zvPrev.onclick = () => zvShow(ZV.k - 1);
  el.zvNext.onclick = () => zvShow(ZV.k + 1);
  el.zvPick.onclick = () => {
    if (!ZV.onToggle) return;
    ZV.onToggle(ZV.k, 'toggle');
    zvSyncPick();
  };
  el.zvImg.onerror = () => { el.zvTip.textContent = '这张加载不出来（可能已删除或链接过期）'; };
  if (el.zvVid) {
    el.zvVid.onerror = () => {
      if (!el.zvVid.hidden) el.zvTip.textContent = '这个视频加载不出来（可能已删除或链接过期）';
    };
  }
  el.zvImg.ondblclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (ZV.z > 1) { ZV.z = 1; ZV.tx = 0; ZV.ty = 0; } else ZV.z = 2.5;
    zvApply();
  };
  st.addEventListener('wheel', (e) => {
    if (el.zoomView.hidden) return;
    if (ZV.video) return;                // 视频素材不缩放（滚轮留给播放器/页面）
    e.preventDefault();
    const nz = Math.min(6, Math.max(1, ZV.z * (e.deltaY < 0 ? 1.18 : 1 / 1.18)));
    if (nz === 1) { ZV.tx = 0; ZV.ty = 0; }
    ZV.z = nz;
    zvApply();
  }, { passive: false });
  st.addEventListener('pointerdown', (e) => {
    if (ZV.video || ZV.z <= 1) return;
    ZV.drag = { x: e.clientX - ZV.tx, y: e.clientY - ZV.ty };
    ZV.dragged = false;
    el.zvImg.style.cursor = 'grabbing';
    try { st.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
  });
  st.addEventListener('pointermove', (e) => {
    if (!ZV.drag) return;
    ZV.tx = e.clientX - ZV.drag.x;
    ZV.ty = e.clientY - ZV.drag.y;
    ZV.dragged = true;
    zvApply();
  });
  const endDrag = (e) => {
    if (!ZV.drag) return;
    ZV.drag = null;
    el.zvImg.style.cursor = ZV.z > 1 ? 'grab' : 'zoom-in';
    try { st.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
  };
  st.addEventListener('pointerup', endDrag);
  st.addEventListener('pointercancel', endDrag);
  // 点空白处关闭；刚拖过的那一下不算（否则放大后挪一下图就没了）
  el.zoomView.addEventListener('click', (e) => {
    if (ZV.dragged) { ZV.dragged = false; return; }
    if (e.target === el.zoomView || e.target === el.zvStage) zvClose();
  });
}

/* 勾选状态回读写：给 zv 的 onToggle 用（k 是当前展示顺序里的第几个，格子可能已拖过顺序） */
function pkZoomToggle(grid) {
  return (k, act) => {
    const cells = $$('.pk-item', grid);
    const cell = cells[k] || cells[0];
    const c = cell && cell.querySelector('input[data-pi]');
    if (!c) return false;
    if (act === 'toggle') { c.checked = !c.checked; pkSum(); }
    return c.checked;
  };
}

/* 本地「挑素材」弹层 / 已归档图文「调整素材顺序」共用：拖动格子重新排序。
   挑素材：顺序 = 归档顺序，开始归档时按当前 DOM 顺序传 pick（全选但改过顺序也传），
   后端 pick_album_materials 顺序变了就按新顺序重编号 1..N。
   调整素材顺序（#moGrid）：保存时传 order（旧下标的新排列），后端改磁盘文件名 + 库。 */
const PK_ORDER = { drag: null, suppress: false, supGrid: null, gen: 0 };

function pkRenumber(grid) {
  $$('.pk-item', grid).forEach((c, idx) => {
    const no = c.querySelector('.pk-no');
    if (no) no.textContent = String(idx + 1);
  });
}
/* 绑定格子拖动：grid 内 .pk-item 按住左键 → 位移 ≥6px 才进拖动态；
   skipSel 里的元素（放大按钮）不参与拖动；onDrop(grid, moved) 松手后调用。 */
function pkDragBind(grid, skipSel, onDrop) {
  grid.onpointerdown = (e) => {
    if (e.button !== 0) return;
    const cell = e.target.closest ? e.target.closest('.pk-item') : null;
    if (!cell) return;
    if (skipSel && e.target.closest(skipSel)) return;
    PK_ORDER.drag = { cell, grid, x0: e.clientX, y0: e.clientY, moved: false,
                      pid: e.pointerId, onDrop: onDrop || null };
    document.addEventListener('pointermove', pkDragMove, true);
    document.addEventListener('pointerup', pkDragEnd, true);
    document.addEventListener('pointercancel', pkDragEnd, true);
  };
  // 拖动排序后浏览器会补发一次 click（落在格子上会切勾选 / 误触放大）→ 吞掉那一下
  if (!grid.dataset.ordBound) {
    grid.dataset.ordBound = '1';
    grid.addEventListener('click', (e) => {
      if (!PK_ORDER.suppress || PK_ORDER.supGrid !== grid) return;
      e.preventDefault();
      e.stopPropagation();
      PK_ORDER.suppress = false;
      PK_ORDER.supGrid = null;
    }, true);
  }
}

function pkDragMove(e) {
  const d = PK_ORDER.drag;
  if (!d || e.pointerId !== d.pid) return;
  if (!d.moved) {
    if (Math.abs(e.clientX - d.x0) < 6 && Math.abs(e.clientY - d.y0) < 6) return;
    d.moved = true;
    d.cell.classList.add('dragging');
    d.cell.style.pointerEvents = 'none';
    // 拖起来前可能已经拉出一点蓝色文字选区 → 清掉，拖拽过程干干净净
    try { const sel = window.getSelection(); if (sel && sel.removeAllRanges) sel.removeAllRanges(); } catch (err) { /* 忽略 */ }
    if (d.grid) $$('video', d.grid).forEach((v) => {
      try { v.pause(); } catch (err) { /* 忽略 */ }
      if (v.classList.contains('pk-vid')) v.classList.remove('on');
    });
  }
  e.preventDefault();
  const grid = d.grid;
  const elAt = document.elementFromPoint(e.clientX, e.clientY);
  const tgt = elAt && elAt.closest ? elAt.closest('.pk-item') : null;
  if (!grid || !tgt || tgt === d.cell || tgt.parentNode !== grid) return;
  const r = tgt.getBoundingClientRect();
  const before = (e.clientY < r.top + r.height / 2) ||
    (Math.abs(e.clientY - (r.top + r.height / 2)) < r.height * 0.2 && e.clientX < r.left + r.width / 2);
  grid.insertBefore(d.cell, before ? tgt : tgt.nextSibling);
  pkRenumber(grid);
}
function pkDragEnd(e) {
  const d = PK_ORDER.drag;
  if (!d) return;
  if (e && e.pointerId != null && e.pointerId !== d.pid) return;
  PK_ORDER.drag = null;
  document.removeEventListener('pointermove', pkDragMove, true);
  document.removeEventListener('pointerup', pkDragEnd, true);
  document.removeEventListener('pointercancel', pkDragEnd, true);
  d.cell.classList.remove('dragging');
  d.cell.style.pointerEvents = '';
  if (d.moved && d.grid) $$('video', d.grid).forEach((v) => {
    try { v.pause(); } catch (err) { /* 忽略 */ }
    if (v.classList.contains('pk-vid')) {
      v.classList.remove('on');
      try { v.currentTime = 0; } catch (err) { /* 忽略 */ }
    }
  });
  if (d.moved) {
    PK_ORDER.suppress = true;
    PK_ORDER.supGrid = d.grid;
    const my = ++PK_ORDER.gen;
    setTimeout(() => {
      if (PK_ORDER.gen !== my) return;
      PK_ORDER.suppress = false;
      PK_ORDER.supGrid = null;
    }, 90);
  }
  if (d.onDrop) { try { d.onDrop(d.grid, d.moved); } catch (err) { /* 忽略 */ } }
}

/* 暂停弹层里所有正在悬停预览的视频（关闭弹层 / 打开放大层 / 开始拖动时用） */
function pkStopPreviews() {
  ['pkGrid', 'moGrid'].forEach((id) => {
    const box = document.getElementById(id);
    if (!box) return;
    $$('video', box).forEach((v) => {
      try { v.pause(); } catch (e) { /* 忽略 */ }
      try { v.currentTime = 0; } catch (e) { /* 忽略 */ }
      if (v.classList.contains('pk-vid')) v.classList.remove('on');
    });
  });
}

function openPick(it) {
  const imgs = pickImgs(it);
  const box = document.getElementById('pickModal');
  const grid = document.getElementById('pkGrid');
  if (!box || !grid) return;
  pickCtx = { it };
  document.getElementById('pkCount').textContent = imgs.length + ' 张';
  grid.innerHTML = imgs.map((x, i) => {
    const canVid = !!(x.video && x.src);
    // 视频素材：叠一层静音循环预览（默认藏，鼠标移上来才播，和油猴挑素材同一手感）
    const vid = canVid
      ? `<video class="pk-vid" muted loop playsinline preload="none" poster="${esc(x.thumb)}" src="${esc(x.src)}"></video>`
      : '';
    const vTip = x.video ? (canVid ? '，悬停可播放预览，点 ⤢ 放大播放' : '') : '';
    return `<label class="pk-item${x.video ? ' is-vid' : ''}" title="第 ${i + 1} 张${x.video ? '（是段视频，带声音的取视频轨）' + vTip : ''}；拖动可调整归档顺序">
      <input type="checkbox" data-pi="${i}" checked />
      <img src="${esc(x.thumb)}" alt="" loading="lazy" draggable="false" />
      ${vid}
      <b class="pk-z" data-zi="${i}" title="${x.video ? '放大播放' : '放大看这张'}">⤢</b>
      <i class="pk-no">${i + 1}</i>${x.video ? '<b class="pk-v">视频</b>' : ''}
    </label>`;
  }).join('');
  box.hidden = false;
  pkSum();
  grid.onchange = (e) => { if (e.target && e.target.dataset.pi !== undefined) pkSum(); };
  pkDragBind(grid, '.pk-z', null);
  // 视频格：鼠标移上来直接静音循环播，移开暂停回到封面
  $$('.pk-item', grid).forEach((cell) => {
    const v = cell.querySelector('video.pk-vid');
    if (!v) return;
    cell.addEventListener('mouseenter', () => {
      if (PK_ORDER.drag && PK_ORDER.drag.moved) return;
      v.classList.add('on');
      try { v.currentTime = 0; } catch (e) { /* 忽略 */ }
      try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 忽略 */ }
    });
    cell.addEventListener('mouseleave', () => {
      try { v.pause(); } catch (e) { /* 忽略 */ }
      v.classList.remove('on');
      try { v.currentTime = 0; } catch (e) { /* 忽略 */ }
    });
    v.addEventListener('error', () => { v.classList.remove('on'); });
  });
  // 放大：右上角 ⤢ 或双击格子。按当前拖好的顺序翻页；勾选状态按原下标对应
  const curCells = () => $$('.pk-item', grid);
  const curList = () => curCells().map((c) => {
    const inp = c.querySelector('input[data-pi]');
    return imgs[Number(inp && inp.dataset.pi)] || {};
  });
  const zoom = (orig) => {
    const list = curList();
    let pos = curCells().findIndex((c) => {
      const inp = c.querySelector('input[data-pi]');
      return inp && Number(inp.dataset.pi) === Number(orig);
    });
    if (pos < 0) pos = 0;
    pkStopPreviews();
    zvOpen(list, pos, pkZoomToggle(grid));
  };
  grid.onclick = (e) => {
    const z = e.target.closest('.pk-z');
    if (!z) return;
    e.preventDefault();
    e.stopPropagation();
    zoom(Number(z.dataset.zi) || 0);
  };
  grid.ondblclick = (e) => {
    const c = e.target.closest('.pk-item');
    if (!c) return;
    e.preventDefault();
    const inp = c.querySelector('input[data-pi]');
    if (inp) zoom(Number(inp.dataset.pi));
  };
  document.getElementById('pkAll').onclick = () => {
    $$('input[data-pi]', grid).forEach((c) => { c.checked = true; });
    pkSum();
  };
  document.getElementById('pkNone').onclick = () => {
    $$('input[data-pi]', grid).forEach((c) => { c.checked = false; });
    pkSum();
  };
  document.getElementById('pkGo').onclick = () => {
    const pick = [];
    curCells().forEach((c) => {
      const inp = c.querySelector('input[data-pi]');
      if (inp && inp.checked) pick.push(Number(inp.dataset.pi));
    });
    if (!pick.length) return toast('一张都没选');
    box.hidden = true;
    pkStopPreviews();
    const sorted = pick.slice().sort((a, b) => a - b);
    const sameOrder = pick.every((v, i) => v === sorted[i]);
    // 全选且没改顺序 → 老路径（不带 pick）；改过顺序（哪怕全选）→ 带 pick，后端按新顺序重编号 1..N
    startDownload(it, (pick.length === imgs.length && sameOrder) ? null : pick);
  };
  $$('[data-pkclose]', box).forEach((b) => {
    b.onclick = () => { zvClose(); box.hidden = true; pkStopPreviews(); };
  });
  const bg = $('.modal-bg', box);
  if (bg) bg.onclick = () => { zvClose(); box.hidden = true; pkStopPreviews(); };
}

function pkSum() {
  const grid = document.getElementById('pkGrid');
  if (!grid) return;
  const all = $$('input[data-pi]', grid);
  const n = all.filter((c) => c.checked).length;
  const sum = document.getElementById('pkSum');
  if (sum) sum.textContent = `已选 ${n} / ${all.length}`;
  const go = document.getElementById('pkGo');
  if (go) go.disabled = n === 0;
}

/* ───────────── 已归档图文：调整素材顺序 ─────────────
   本地库里的图文/多视频作品（it.album.files）已经按文件名 `_序号` 排好序。
   「素材顺序」按钮打开弹层：缩略图格子拖动排序（和挑素材同一套 pkDragBind），
   保存 → POST /api/album/reorder {id, order}：后端把素材文件按新顺序重命名 1..N、
   同步库里的 album/path/name/size，之后轮播、大屏、重新合成的顺序都按新顺序来。 */
const MO = { it: null, vid: '', list: [], grid: null, busy: false };

function moOrder(grid) {
  return $$('.pk-item', grid || MO.grid).map((c) => Number(c.dataset.mi));
}
/* 保留素材的新顺序（旧下标、按当前 DOM 顺序）；打了「将删除」标记（.to-del）的不算 */
function moKeepOrder(grid) {
  return $$('.pk-item:not(.to-del)', grid || MO.grid).map((c) => Number(c.dataset.mi));
}
function moDelCount(grid) {
  return $$('.pk-item.to-del', grid || MO.grid).length;
}
/* 格子左上角 ✕：先标记「将删除」（红框+变暗），再点一下取消；点保存才真删（进回收站） */
function moToggleDel(mi) {
  const grid = MO.grid;
  if (!grid) return;
  const cell = grid.querySelector(`.pk-item[data-mi="${mi}"]`);
  if (!cell) return;
  cell.classList.toggle('to-del');
  const off = cell.classList.contains('to-del');
  if (off) {
    const v = cell.querySelector('video');
    if (v) { try { v.pause(); } catch (e) {} try { v.currentTime = 0; } catch (e) {} }
  }
  const del = cell.querySelector('.pk-del');
  if (del) del.title = off ? '取消删除（保留这个素材）' : '删除这个素材';
  moPaintSum();
}
function moPaintSum() {
  const grid = MO.grid;
  const sum = document.getElementById('moSum');
  const btn = document.getElementById('moSave');
  if (!grid || !sum) return;
  const order = moOrder(grid);
  const kept = moKeepOrder(grid);
  const nDel = order.length - kept.length;
  const same = nDel === 0 && order.every((v, i) => v === i);
  if (!kept.length) {
    sum.textContent = '至少要保留 1 个素材';
  } else if (!nDel) {
    sum.textContent = same
      ? `共 ${order.length} 个素材 · 当前顺序`
      : `新顺序：${order.map((v) => v + 1).join(' → ')}`;
  } else {
    sum.textContent = `新顺序：${kept.map((v) => v + 1).join(' → ')} · 将删除 ${nDel} 个素材`;
  }
  if (btn) {
    btn.disabled = same || MO.busy || !kept.length;
    btn.textContent = MO.busy ? '保存中…' : (nDel ? `保存（删除 ${nDel} 个素材）` : '保存顺序');
  }
}
/* 放大看：按当前拖动后的顺序列出全部素材；图片滚轮缩放，视频段直接播放（带控制条） */
function moZoom(orig) {
  const grid = MO.grid;
  if (!grid) return;
  const list = [];
  let pos = 0;
  $$('.pk-item', grid).forEach((c) => {
    const mi = Number(c.dataset.mi);
    const x = MO.list[mi];
    if (!x) return;
    if (mi === orig) pos = list.length;
    list.push(x.k === 'video'
      ? { thumb: '', video: true, src: x.url }
      : { thumb: x.url, video: false });
  });
  if (!list.length) return;
  pkStopPreviews();
  zvOpen(list, pos, null);
}
/* 保存成功后把新 album 写回所有缓存里同 id 的作品对象，并重画当前播放页 */
function moApplyAlbum(vid, res) {
  const seen = new Set();
  const sync = (x) => {
    if (!x || seen.has(x) || String(x.id) !== String(vid)) return;
    seen.add(x);
    if (res.album) x.album = res.album;
    if (res.path) x.path = res.path;
    if (res.name) x.name = res.name;
    if (res.size != null) x.size = res.size;
    delete x._imgs;
    delete x._music;
    x._imgReset = true;            // renderDyImg 看到它会重建 DOM（素材数没变也得按新顺序重画）
  };
  const arrays = [S.list, S.playList, adList, S.dyw && S.dyw.items];
  if (S.wall && S.wall.panels) S.wall.panels.forEach((p) => arrays.push(p && p.items));
  arrays.forEach((arr) => { if (Array.isArray(arr)) arr.forEach(sync); });
  sync(curItem());
  const cur = curItem();
  if (S.playing && cur && String(cur.id) === String(vid)) {
    // 素材顺序/删除保存后重画：连背景音乐一起回到 0、从头播新顺序的第一项。
    // 不归零的话新时间线 i=0 只停 400ms，随后音乐按**旧进度**把画面映射回中段/别的一段，
    // 看起来就像「保存后视频没刷新，手动刷新页面才更新」（2026-12-28 用户报）。
    try {
      if (el.pAudio && el.pAudio.dataset && el.pAudio.dataset.src) el.pAudio.currentTime = 0;
    } catch (e) {}
    try { showFeed(adNavOn ? adIdx : S.idx); } catch (e) {}
    // 音乐和画面是同时归零的，不用等 seek 落地：撤掉 hold，第一帧起就按 0 附近同步
    try { if (imgTL) { imgTL.hold = 0; imgTL.mt = 0; } } catch (e) {}
  }
}
/* 重排保存后：改文件名/更新库是同步立刻返回的，合成视频由后端在后台线程按新顺序重做。
   这里轻量轮询 /api/album/mix?id= 看结果，不占着保存按钮/弹窗（弹层已经关了）。
   同一条作品又保存了一次 → 旧轮询作废（MO_WATCH 序号变了），只认最后一次。 */
const MO_WATCH = {};
async function moWatchMix(vid, note, head) {
  const key = String(vid);
  const nt = note || '';
  const hd = head || '';
  const seq = (MO_WATCH[key] || 0) + 1;
  MO_WATCH[key] = seq;
  for (let i = 0; i < 900; i++) {            // 最多看 15 分钟（首次 0.3s，之后 1s 一次）
    await new Promise((r) => setTimeout(r, i ? 1000 : 300));
    if (MO_WATCH[key] !== seq) return;
    let st = null;
    try { st = await api('/api/album/mix?id=' + encodeURIComponent(key)); } catch (e) { continue; }
    if (!st) continue;
    if (st.state === 'done') {
      const rm = (st.removed || []).length;
      // 把保存摘要带上：合成很快完成时第一条提示会被这条顶掉，别把「删了几个」弄丢了
      toast(`${hd ? hd + ' · ' : ''}后台合成完成：已重新合成视频${rm ? ' · 已清理旧合成 ' + rm + ' 个' : ''}${nt}`, nt ? 8000 : 4000);
      return;
    }
    if (st.state === 'error') {
      toast(`${hd ? hd + ' · ' : ''}后台合成视频失败：${st.error || '未知错误'}（素材顺序已保存，旧合成视频已保留）${nt}`, 8000);
      return;
    }
    if (st.state === 'none') return;         // 没任务了（服务重启过 / 记录被清）
  }
}
async function moSave() {
  if (MO.busy || !MO.grid) return;
  const grid = MO.grid;
  const all = moOrder(grid);
  const order = moKeepOrder(grid);           // 保留素材的新顺序；标「将删除」的不在列表里 = 后端删掉
  const nDel = all.length - order.length;
  if (!order.length) return toast('至少要保留 1 个素材');
  const same = nDel === 0 && all.every((v, i) => v === i);
  if (same) return;
  if (nDel > 0) {
    const delNos = $$('.pk-item.to-del', grid).map((c) => Number(c.dataset.mi) + 1);
    const tip = `删除第 ${delNos.join('、')} 个素材（共 ${nDel} 个）？\n删掉的素材文件会移进回收站（可还原）；剩下的素材按新顺序重排，合成视频也会重做。`;
    if (!(await askConfirm({ title: '删除素材', text: tip, ok: '删除并保存', danger: true }))) return;
  }
  MO.busy = true;
  moPaintSum();
  try {
    const d = await post('/api/album/reorder', { id: MO.vid, order });
    if (!d || !d.ok) throw new Error((d && d.error) || '保存失败');
    const vid = MO.vid;
    MO.busy = false;
    pkStopPreviews();
    const box = document.getElementById('matOrdModal');
    if (box) box.hidden = true;
    moApplyAlbum(vid, d);
    const mx = d && d.mix;
    const dl = (d.deleted || []).length;
    const tf = d.trash_failed || [];
    const note = tf.length ? ` · 注意：${tf.length} 个素材没移入回收站（${tf.join('；')}），已尽量留在原目录` : '';
    const baseMsg = dl
      ? `已删除 ${dl} 个素材${d.renamed ? '，重命名 ' + d.renamed + ' 个素材' : ''}`
      : `已保存新顺序（重命名 ${d.renamed || 0} 个素材）`;
    if (mx && mx.pending) {
      // 保存立刻完成（弹层已关）；合成在后台跑，结果出来后由 moWatchMix 再提示
      toast(`${baseMsg} · 正在后台重新合成视频…${note}`, note ? 8000 : 3000);
      moWatchMix(vid, note, baseMsg);
    } else if (mx && mx.ok === false) {
      toast(`${baseMsg}，但合成视频失败：${mx.error || '未知错误'}（旧合成视频已保留）${note}`, 8000);
    } else if (mx && mx.done) {
      const rm = (mx.removed || []).length;
      toast(`${baseMsg} · 已重新合成视频${rm ? ' · 已清理旧合成 ' + rm + ' 个' : ''}${note}`, note ? 8000 : 4000);
    } else {
      toast((d.changed ? baseMsg : '顺序没变') + note, note ? 8000 : 900);
    }
  } catch (e) {
    MO.busy = false;
    moPaintSum();
    toast(String((e && e.message) || e) || '保存失败');
  }
}
function openMatOrd(it) {
  const box = document.getElementById('matOrdModal');
  const grid = document.getElementById('moGrid');
  if (!box || !grid) return;
  const files = (it && it.album && it.album.files) || [];
  if (files.length < 2) return toast('这条作品只有一个素材，不用调整顺序');
  const vid = String(it.id || '');
  const enc = encodeURIComponent(vid);
  const rev = Date.now();          // 绕开浏览器对同一个 /media?n= 地址的旧缓存（后端也已 no-store）
  const list = files.map((x, i) => ({
    k: x.k === 'video' ? 'video' : 'img',
    url: '/media/' + enc + '?n=' + i + '&r=' + rev,
    f: x.f || '',
  }));
  MO.it = it; MO.vid = vid; MO.list = list; MO.grid = grid; MO.busy = false;
  document.getElementById('moCount').textContent = files.length + ' 个素材';
  grid.innerHTML = list.map((x, i) => {
    const media = x.k === 'video'
      ? `<video src="${esc(x.url)}" muted loop playsinline preload="auto" draggable="false"></video>`
      : `<img src="${esc(x.url)}" alt="" draggable="false" />`;
    const z = `<b class="pk-z" data-zi="${i}" title="${x.k === 'video' ? '放大播放' : '放大看这张'}">⤢</b>`;
    return `<div class="pk-item mo-item${x.k === 'video' ? ' is-vid' : ''}" data-mi="${i}" title="第 ${i + 1} 个素材${x.k === 'video' ? '（视频段，悬停可播放预览，点 ⤢ 放大播放）' : ''}；拖动调整顺序">
      ${media}${z}<b class="pk-del" data-del="${i}" title="删除这个素材">✕</b><i class="pk-no">${i + 1}</i>${x.k === 'video' ? '<b class="pk-v">视频</b>' : ''}
    </div>`;
  }).join('');
  box.hidden = false;
  // 视频段格子：鼠标移上来直接静音循环预览，移开暂停回到首帧（标了「将删除」的不再预览）
  $$('.pk-item', grid).forEach((cell) => {
    const v = cell.querySelector('video');
    if (!v) return;
    cell.addEventListener('mouseenter', () => {
      if ((PK_ORDER.drag && PK_ORDER.drag.moved) || cell.classList.contains('to-del')) return;
      try { v.currentTime = 0; } catch (e) { /* 忽略 */ }
      try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 忽略 */ }
    });
    cell.addEventListener('mouseleave', () => {
      try { v.pause(); } catch (e) { /* 忽略 */ }
      try { v.currentTime = 0; } catch (e) { /* 忽略 */ }
    });
  });
  pkDragBind(grid, '.pk-z, .pk-del', () => moPaintSum());
  grid.onclick = (e) => {
    const del = e.target.closest('.pk-del');
    if (del) {
      e.preventDefault();
      e.stopPropagation();
      moToggleDel(Number(del.dataset.del));
      return;
    }
    const z = e.target.closest('.pk-z');
    if (!z) return;
    e.preventDefault();
    e.stopPropagation();
    moZoom(Number(z.dataset.zi));
  };
  grid.ondblclick = (e) => {
    if (e.target.closest('.pk-del')) return;
    const c = e.target.closest('.pk-item');
    if (!c) return;
    e.preventDefault();
    moZoom(Number(c.dataset.mi) || 0);
  };
  const save = document.getElementById('moSave');
  if (save) save.onclick = moSave;
  $$('[data-moclose]', box).forEach((b) => {
    b.onclick = () => { zvClose(); box.hidden = true; pkStopPreviews(); };
  });
  moPaintSum();
}
if (el.pMatOrd) el.pMatOrd.onclick = () => {
  const it = curItem();
  if (it) openMatOrd(it);
};

el.pChipSearch.onclick = () => {
  const it = curItem();
  if (!it) return;
  playToSearch(el.pChipTxt.textContent);   // 播放页那条历史先退掉，别 replace 撞地址
};
/* 「识别画面」：截当前这一帧 → 后端以图搜库（Drecall）→ 跳搜索结果页。
   本地作品两条路都行（前端截图 / 后端从磁盘抽帧）；线上作品只有 CDN 直链，
   本地没有文件，全靠前端截图 —— 截不到就直说，别让后端拿个 aweme id 去找作品。 */
el.pChipFile.onclick = async () => {
  const it = curItem();
  if (!it || !it.id) return;
  if (el.pChipFile.dataset.busy === '1') return;
  const btn = el.pChipFile;
  const label = btn.innerHTML;
  btn.dataset.busy = '1';
  btn.classList.add('busy');
  btn.innerHTML = '<b>识别中…</b>';
  toast('正在截这一帧，并在全库里找相似…', 10000);
  try {
    const snap = snapFrame();
    if (!snap && it._ext) {
      toast('画面还没加载出来，等一秒再点（线上作品只能截当前画面）');
      return;
    }
    const body = { vid: it.id, t: el.video ? (el.video.currentTime || 0) : 0 };
    if (snap) body.data = snap;
    if (imgTL && it.album) body.n = imgTL.i;     // 图文：第几张素材（后端按清单取原图）
    let r;
    try {
      r = await post('/api/frame/search', body);
    } catch (e) {
      toast('识别失败：' + (e.message || e), 5000);
      return;
    }
    if (!r || !r.ok) { toast((r && r.error) || '识别失败', 6000); return; }
    if (!r.items || !r.items.length) { toast('库里没找到相似的作品'); return; }
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    IMGQ.set(token, {
      qimg: r.qimg || snap || '', n: r.n, unmatched: r.unmatched || 0,
      ms: r.ms || 0, engine: r.engine_ms || 0, items: r.items, idx: r.idx || null,
      q: '', counts: r.counts || null, sem_error: r.sem_error || '',
      // 这张图在服务端也有个 token：索引落后时前端要补第二枪，带着它回去
      // 后端就能取回同一张图，不用把整帧再传一遍
      stok: r.token || '', vid: it.id,
      need_refresh: !!r.need_refresh, added: r.added || 0,
    });
    imgqSave();
    const go = () => {
      hideToast();
      el.q.value = '';
      el.qClear.hidden = true;
      goMode('search', { img: token, tab: 'all', q: '' });
    };
    if (S.playing) settleBack(go); else go();
  } finally {
    btn.dataset.busy = '';
    btn.classList.remove('busy');
    btn.innerHTML = label;
  }
};

// 文案「展开 / 收起」：解除 3 行截断
el.pMore.onclick = (e) => {
  e.stopPropagation();
  const open = el.pTitle.classList.toggle('open');
  el.pMore.textContent = open ? '收起' : '展开';
};

/* 复制文本：clipboard API 只在安全上下文（https / localhost）有，
   用 http://局域网IP:8765 访问时不存在 → 退回 execCommand('copy')（2026-11-18） */
function copyText(t) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(t);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.style.cssText = 'position:fixed;left:-999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    ok ? resolve() : reject(new Error('copy failed'));
  });
}

// 点文件名 = 复制**完整路径**（直接粘到资源管理器地址栏就能定位到文件）；
// 老数据没有 path 时退回文件名；复制失败就把内容弹出来手动抄
el.pFname.onclick = (e) => {
  e.stopPropagation();
  const p = el.pFname.dataset.path || '';
  const t = p || el.pFpath.textContent;
  if (!t) return;
  copyText(t)
    .then(() => toast(p ? '路径已复制' : '文件名已复制'))
    .catch(() => toast(t));
};

/* 图文切换方式开关：开 = 过渡算法（单段视频循环时淡出→定格→淡入；多段之间横向滑动），
   关 = 直接切（单段视频硬循环：播完立刻从头重播；多段硬切下一段）。状态记 localStorage，
   换条 / 刷新后保持；只在播放页图文作品下显示。 */
function syncImgCutBtn() {
  if (!el.pImgCut) return;
  el.pImgCut.classList.toggle('on', !S.imgCut);
  if (el.pImgCutTxt) el.pImgCutTxt.textContent = S.imgCut ? '直接切' : '过渡切';
  el.pImgCut.title = S.imgCut
    ? '图文切换方式：直接切（单段视频硬循环、多段硬切下一段，无过渡）· 点一下切回过渡算法'
    : '图文切换方式：过渡算法（单段视频循环淡出→定格→淡入；多段横向滑动）· 点一下改成直接切';
}
if (el.pImgCut) el.pImgCut.onclick = (e) => {
  e.stopPropagation();
  S.imgCut = !S.imgCut;
  try { localStorage.setItem('dylib_img_cut', S.imgCut ? '1' : '0'); } catch (err) {}
  syncImgCutBtn();
  // 单段视频正在播：模式切换后从头对齐一次（避免从「淡出定格」的半透明态硬切/来回跳进度）
  if (imgTL && imgTL.imgs.length === 1 && imgTL.imgs[0].video) {
    try { goImg(0, true, true); } catch (err) {}
  }
  toast(S.imgCut ? '图文切换：直接切（单段硬循环 / 多段硬切下一段）'
    : '图文切换：过渡算法（循环淡入淡出 / 横向滑动）');
};

/* 图文作品：点左右箭头手动翻页；点画面 = 播放/暂停（轮播和背景音乐一起停），
   双击 = 喜欢。跟原版手势一致，点一下就翻下一张那种是错的。 */
// 当前是第几段一律以时间线 imgTL.i 为准（S.dyImg 只是给地址栏/别处看的副本，
// 别用来算下一段 —— 会被时间线自己推进后对不上）
el.pImgPrev.onclick = (e) => { e.stopPropagation(); if (!imgTL) return; goImg(imgTL.i - 1); startImgAuto(); };
el.pImgNext.onclick = (e) => { e.stopPropagation(); if (!imgTL) return; goImg(imgTL.i + 1); startImgAuto(); };
el.pImgTrack.onclick = () => {
  if (suppressClick || !imgTL) return;
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; }
  clickTimer = setTimeout(() => { clickTimer = null; togglePlay(); }, 260);
};
el.pImgTrack.addEventListener('dblclick', () => {
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
  doLikeBurst();
});

/* 清晰度：原版「智能 / 1080P / 720P / 540P」那个菜单。
   作品的**列表接口不带 bit_rate**，只有 aweme/detail 有，所以点开菜单时才打一次
   `/api/dy/rates?id=<aweme_id>`（后端按 id 缓存 1 小时），不在列表里预取。
   「智能」= 接口默认给的那条直链；选具体档位就换成那一档的直链，换完保持进度和播放状态。 */
function closeQMenu() { if (el.qMenu && !el.qMenu.hidden) el.qMenu.hidden = true; }

function applyQuality(it, rate) {
  if (!it._src0) it._src0 = it._src;              // 记住默认那条 = 智能
  it._q = rate ? rate.label : '';
  it._src = rate ? rate.url : it._src0;
  el.qTxt.textContent = it._q || '智能';
  if (el.video.hidden) return;                    // 图文页主视频是空的，别动
  const t = el.video.currentTime;
  const wasPlaying = !el.video.paused;
  el.video.src = it._src;
  el.video.load();
  el.video.addEventListener('loadedmetadata', () => {
    try { el.video.currentTime = t; } catch (e) {}
  }, { once: true });
  if (wasPlaying) el.video.play().catch(() => {});
  toast('清晰度：' + (it._q || '智能'));
}

async function openQMenu() {
  if (!el.qMenu.hidden) return closeQMenu();
  closeSMenu();
  closeVMenu();
  const it = curItem();
  if (!it) return;
  if (!it._ext) {
    // 本地视频：列出「原画 + 已转码的分辨率版本」（/api/variants），点了切换播放源并保持当前时间
    const vid = String(it.id || '');
    el.qMenu.hidden = false;
    el.qMenu.innerHTML = '<div class="pb-menu-tip">读取版本…</div>';
    const d = await api('/api/variants?id=' + encodeURIComponent(vid)).catch(() => null);
    if (el.qMenu.hidden || curItem() !== it) return;
    if (!d || !d.ok) {
      el.qMenu.innerHTML = '<div class="pb-menu-tip">' + esc((d && d.error) || '拿不到版本列表') + '</div>';
      return;
    }
    it._varItems = d.items || [];
    const curR = it._localRes || '';
    const rowL = (label, val) => `<button data-lr="${esc(val)}"${curR === val ? ' class="on"' : ''}>${esc(label)}</button>`;
    let html = rowL('原画', '');
    html += (d.items || []).map((v) => rowL(v.label || String(v.res).toUpperCase(), v.res)).join('');
    if (!(d.items || []).length) html += '<div class="pb-menu-tip">还没有压缩版本<br>右侧「转码压缩」可生成</div>';
    el.qMenu.innerHTML = html;
    el.qMenu.querySelectorAll('button').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        applyLocalRes(it, b.dataset.lr || '');
        closeQMenu();
      };
    });
    return;
  }
  el.qMenu.hidden = false;
  el.qMenu.innerHTML = '<div class="pb-menu-tip">读取清晰度…</div>';
  if (!it._rates) {
    // 站内 id 是 `dy_<aweme_id>`，接口只要数字那一段
    const aid = String(it.id || '').replace(/\D/g, '');
    const d = await api('/api/dy/rates?id=' + encodeURIComponent(aid)).catch(() => null);
    if (!d || !d.ok) {
      el.qMenu.innerHTML = '<div class="pb-menu-tip">' +
        esc((d && d.error) || '拿不到清晰度') + '</div>';
      return;
    }
    it._rates = d.rates || [];
  }
  if (el.qMenu.hidden) return;                    // 加载过程中被关掉了
  const cur = it._q || '';
  const row = (label, val) =>
    `<button data-q="${esc(val)}"${cur === val ? ' class="on"' : ''}>${esc(label)}</button>`;
  let html = row('智能', '');
  html += (it._rates || []).map((r) => row(r.label, r.label)).join('');
  if (!(it._rates || []).length) {
    html = '<div class="pb-menu-tip">这条只有一档</div>' + html;
  }
  el.qMenu.innerHTML = html;
  el.qMenu.querySelectorAll('button').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const v = b.dataset.q;
      applyQuality(it, v ? (it._rates || []).find((r) => r.label === v) : null);
      closeQMenu();
    };
  });
}

el.pQuality.onclick = (e) => { e.stopPropagation(); openQMenu(); };
document.addEventListener('click', (e) => {
  if (el.qMenu && !el.qMenu.hidden &&
      !e.target.closest('#pQuality') && !e.target.closest('#qMenu')) closeQMenu();
  if (el.dmSet && !el.dmSet.hidden &&
      !e.target.closest('#dmSet') && !e.target.closest('#pDmOn') && !e.target.closest('#tmDmSet')) dmSetClose();
  if (el.sMenu && !el.sMenu.hidden &&
      !e.target.closest('#pRate') && !e.target.closest('#sMenu')) closeSMenu();
  if (e.target.closest && !e.target.closest('#pVolWrap')) closeVMenu();
});

el.pLoop.onclick = () => {
  S.loop = !S.loop;
  localStorage.setItem('loop', S.loop ? '1' : '0');
  el.pLoop.classList.toggle('on', S.loop);
  toast(S.loop ? '连播开：播完自动下一个' : '单曲循环');
};

/* ══════════════════════════════════════════════════════════
   作者
   ══════════════════════════════════════════════════════════ */
let authorOffset = 0;
let authorCache = [];

/* ─────────── 「作者」标签页：筛作者（与作者主页里筛作品是两回事） ───────────
   条件全部在后端 SQL 里筛，COUNT 与分页共用一套 WHERE，翻页不会前后不一致。 */
const AL_KEYS = ['st', 'fans', 'n', 'ip', 'gd', 'vf', 'img',
                 'dfrom', 'dto', 'lk', 'fw', 'live', 'sec', 'age'];
const AL_DEF = { kw: '', sort: 'n', st: '', fans: '', n: '', ip: '', gd: '', vf: '', img: '',
                 dfrom: '', dto: '', lk: '', fw: '', live: '', sec: '', age: '' };
let AL = Object.assign({}, AL_DEF);
try {
  const saved = JSON.parse(localStorage.getItem('dylib_alf') || 'null');
  if (saved && typeof saved === 'object') AL = Object.assign(AL, saved);
} catch (e) {}

function alSave() {
  try { localStorage.setItem('dylib_alf', JSON.stringify(AL)); } catch (e) {}
}
function alCount() {
  const ds = (AL.dfrom || AL.dto) ? 1 : 0;
  return ds + AL_KEYS.filter((k) => k !== 'dfrom' && k !== 'dto' && AL[k]).length;
}
function alQuery() {
  const p = new URLSearchParams();
  if (AL.kw) p.set('kw', AL.kw);
  if (AL.sort && AL.sort !== 'n') p.set('sort', AL.sort);
  p.set('dir', dirOf('authors', AL.sort || 'n'));
  AL_KEYS.forEach((k) => { if (AL[k]) p.set(k, AL[k]); });
  return p.toString();
}
const AL_OPTS = {
  st: [['', '全部'], ['done', '已核对'], ['unk', '未知'], ['fail', '待人工'], ['review', '待细查'], ['nf', '人工查无']],
  fans: [['', '全部'], ['0', '0 粉'], ['u1k', '<1千'], ['1k', '≥1千'], ['10k', '≥1万'], ['100k', '≥10万']],
  n: [['', '全部'], ['1', '只有1个'], ['2', '2-9'], ['10', '10-49'], ['50', '≥50']],
  ip: [['', '全部'], ['1', '有属地'], ['0', '无属地']],
  gd: [['', '全部'], ['2', '女'], ['1', '男']],
  vf: [['', '全部'], ['1', '有认证']],
  img: [['', '全部'], ['1', '只有纯图']],
  lk: [['', '全部'], ['0', '0 赞'], ['u1w', '<1万'], ['1w', '≥1万'], ['10w', '≥10万'], ['100w', '≥100万']],
  fw: [['', '全部'], ['1', '已关注'], ['0', '未关注']],
  live: [['', '全部'], ['1', '直播中']],
  sec: [['', '全部'], ['1', '私密'], ['0', '非私密']],
  age: [['', '全部'], ['u18', '<18'], ['18', '18-25'], ['26', '26-35'], ['36', '≥36']],
};
function alRow(k, label) {
  return `<div class="af-row"><i>${label}</i><div class="af-seg">${AL_OPTS[k].map(([v, txt]) =>
    `<button data-af="${k}" data-av="${v}" class="${(AL[k] || '') === v ? 'on' : ''}">${txt}</button>`).join('')}</div></div>`;
}
function renderAlPanel() {
  if (!el.alFilterPop) return;
  const hasDate = !!(AL.dfrom || AL.dto);
  el.alFilterPop.innerHTML = `
    <div class="af-head"><b>筛选作者</b><button class="af-reset" id="alReset">重置</button></div>
    <div class="af-row"><i>日期</i>
      <div class="af-dates">
        <input class="af-date" id="alFrom" type="date" data-aldate="dfrom" value="${esc(AL.dfrom || '')}" title="起始日期（含当天）" />
        <span class="af-dash">至</span>
        <input class="af-date" id="alTo" type="date" data-aldate="dto" value="${esc(AL.dto || '')}" title="结束日期（含当天）" />
        ${hasDate ? '<button class="af-clear" id="alClearDate" title="清掉日期区间">×</button>' : ''}
      </div>
    </div>
    ${alRow('st', '状态')}${alRow('fans', '粉丝')}${alRow('lk', '获赞')}${alRow('n', '作品数')}
    ${alRow('age', '年龄')}${alRow('gd', '性别')}${alRow('ip', 'IP属地')}${alRow('vf', '认证')}
    ${alRow('fw', '关注')}${alRow('live', '直播')}${alRow('sec', '私密')}${alRow('img', '纯图')}
    <div class="af-tip">条件会叠加；再点一次同一个选项＝取消。「日期」筛的是「这段时间里发过作品」的号
      —— 卡片上会显示区间内几条 / 总共几条，作品数排序仍按总数。时间基准跟着「时间用发布」开关。${
      hasDate ? '（日期和纯图互斥：纯图号没有发布时间）' : ''}</div>`;
  el.alFilterPop.querySelector('#alReset').onclick = () => {
    const kw = AL.kw, sort = AL.sort;
    AL = Object.assign({}, AL_DEF, { kw, sort });
    alSave(); syncAlBtn(); renderAlPanel(); showAuthors(true);
  };
  const cd = el.alFilterPop.querySelector('#alClearDate');
  if (cd) cd.onclick = () => {
    AL.dfrom = ''; AL.dto = '';
    alSave(); syncAlBtn(); renderAlPanel(); showAuthors(true);
  };
}
function syncAlBtn() {
  if (!el.alFilter) return;
  const n = alCount();
  el.alFilter.classList.toggle('on', n > 0);
  let b = el.alFilter.querySelector('b');
  if (n) {
    if (!b) { b = document.createElement('b'); el.alFilter.appendChild(b); }
    b.textContent = n;
  } else if (b) {
    b.remove();
  }
  el.alFilter.classList.toggle('open', !el.alFilterPop.hidden);
}

function bindAuthorListFilter() {
  if (!el.alFilter) return;
  el.alSort.value = AL.sort || 'n';
  el.alKw.value = AL.kw || '';
  let tmr = 0;
  el.alKw.oninput = () => {
    AL.kw = el.alKw.value.trim();
    clearTimeout(tmr);
    tmr = setTimeout(() => { alSave(); showAuthors(true); }, 300);
  };
  // 作者列表的排序用的是 AL.sort（不是 SORTS），单独渲染可见下拉；原生 select 藏在后面
  const alOpts = [['n', '作品数'], ['fans', '粉丝数'], ['last', '最近更新'], ['name', '昵称']];
  const alHost = $('#alSortDD');
  if (alHost) {
    alHost.innerHTML = sortDDWrap('authors', alOpts, 'al-sort', '', AL.sort || 'n', true);
    const dd = $('.sort-dd', alHost);
    const trig = $('.sort-dd-trig', dd);
    const menu = $('.sort-dd-menu', dd);
    trig.onclick = (e) => {
      e.stopPropagation();
      const open = menu.hidden;
      $$('.sort-dd-menu').forEach((m) => { m.hidden = true; });
      menu.hidden = !open;
    };
    $$('.sort-dd-opt', menu).forEach((opt) => {
      opt.onclick = (e) => {
        e.stopPropagation();
        const v = opt.dataset.v;
        menu.hidden = true;
        if (v === (AL.sort || 'n')) flipDir('authors', v);
        else AL.sort = v;
        el.alSort.value = v;
        trig.querySelector('.sort-dd-lb').textContent = opt.querySelector('span').textContent;
        trig.querySelector('use').setAttribute('href', '#i-' + (dirOf('authors', v) === 'asc' ? 'up' : 'down'));
        alSave(); showAuthors(true);
      };
    });
  }
  el.alSort.onchange = () => { AL.sort = el.alSort.value; alSave(); showAuthors(true); };
  el.alFilter.onclick = (e) => {
    e.stopPropagation();
    el.alFilterPop.hidden = !el.alFilterPop.hidden;
    if (!el.alFilterPop.hidden) renderAlPanel();
    syncAlBtn();
  };
  el.alFilterPop.onclick = (e) => {
    const b = e.target.closest('[data-af]');
    if (!b) return;
    const k = b.dataset.af, v = b.dataset.av;
    AL[k] = (AL[k] === v) ? '' : v;     // 再点一次同一项 = 取消
    alSave(); renderAlPanel(); syncAlBtn(); showAuthors(true);
  };
  // 日期区间：change 才提交。起止填反了自动换过来（人按日历点的时候很常见）
  el.alFilterPop.onchange = (e) => {
    const inp = e.target.closest('input[data-aldate]');
    if (!inp) return;
    const from = el.alFilterPop.querySelector('#alFrom');
    const to = el.alFilterPop.querySelector('#alTo');
    let a = (from && from.value) || '';
    let b = (to && to.value) || '';
    if (a && b && a > b) { const t = a; a = b; b = t; }
    AL.dfrom = a; AL.dto = b;
    alSave(); syncAlBtn(); renderAlPanel(); showAuthors(true);
  };
  document.addEventListener('click', (e) => {
    if (el.alFilterPop.hidden) return;
    if (e.target.closest('#alBar')) return;
    el.alFilterPop.hidden = true;
    syncAlBtn();
  });
  syncAlBtn();
}

async function refreshRepairBtn() {
  try {
    // retry=1：把「待人工」里可重试的也算进来（早期模糊匹配误判的必须能自愈）
    const t = await api('/api/dy/targets?mode=incomplete&retry=1&limit=1');
    const n = t.total || 0;
    el.btnRepair.hidden = n === 0;
    el.btnRepair.textContent = '补全缺字段（' + n + '）';
  } catch (e) {
    el.btnRepair.hidden = true;
  }
}

/* 首页（推荐/最新）头部那颗「待更新 N」胶囊 —— 追更队列的入口。
   数字来自 S.watch（/api/watch），点一下进待更新页。 */
function watchBtnHTML() {
  const n = (S.watch || []).length;
  return `<button class="watch-btn${n ? ' has' : ''}" id="watchBtn"
    title="${n ? n + ' 个号在待更新里：点开看它们的新作品' : '待更新是空的（在抖音页面点悬浮球「加入追更」）'}">待更新<b>${n}</b></button>`;
}

/* ───────────── 「待更新」（追更队列） ─────────────
   油猴在抖音页面上点悬浮球右侧「加入追更」，把那个号塞进这张表。
   首页头部有个胶囊显示条数，点进来就是这些作者的列表；点某一项 = 同时：
     ① 新标签页打开他在抖音的线上主页（看有没有新作品）
     ② 进本地作者主页（看已经归档的）
     ③ 从队列里删掉（看过就算处理过，不留待办）
   线上主页要 sec_uid；没抓过资料的号退化到抖音搜索。 */
async function loadWatch(force) {
  if (!force && S.watchLoaded) return;
  const d = await api('/api/watch').catch(() => null);
  if (!d || !Array.isArray(d.items)) return;
  S.watch = d.items;
  S.watchLoaded = true;
  syncWatchBtn();
}

/* 作者主页工具条上的「加入追更」（原「私信」位）：把这个号塞进待更新队列。
   接口幂等，重复点不会加两条；加完刷新 S.watch —— 侧栏角标、首页胶囊都靠它。 */
async function addWatch(author) {
  if (!author) return;
  const d = await post('/api/watch/add', { author }).catch(() => null);
  if (!d || !d.ok) { toast('加入待更新失败' + (d && d.error ? '：' + d.error : '')); return; }
  await loadWatch(true);
  // 只改这一颗按钮的字，别 renderGrid()：作者页整屏重画会把滚动位置和选中态一起带走
  const b = document.getElementById('ahWatch');
  if (b && b.firstElementChild) b.firstElementChild.textContent = '已在待更新';
  toast(d.added
    ? `已加入待更新：${author} · 侧栏「待更新」里点开看新作品`
    : `${author} 已经在待更新里了`, 6000);
}

/* 追更条数的两处显示：首页头部胶囊（只在推荐/最新页有）+ 侧栏「待更新」角标（常驻）。
   取不到哪个就静默跳过。 */
function syncWatchBtn() {
  const n = (S.watch || []).length;
  const b = document.getElementById('watchBtn');
  if (b) {
    const num = b.querySelector('b');
    if (num) num.textContent = n;
    b.classList.toggle('has', n > 0);
    b.title = n ? `${n} 个号在待更新里：点开看它们的新作品` : '待更新是空的（在抖音页面点悬浮球「加入追更」）';
  }
  const sn = document.getElementById('navWatchN');
  if (sn) {
    sn.textContent = n > 99 ? '99+' : n;
    sn.hidden = !n;
  }
}

function watchHomeUrl(it) {
  const sec = (it && it.sec_uid) || '';
  if (sec) return 'https://www.douyin.com/user/' + encodeURIComponent(sec);
  // 没抓过资料（没有 sec_uid）：退到抖音搜索，至少能落到他
  const kw = (it && (it.new_id || it.dy_id || it.author)) || '';
  return kw ? 'https://www.douyin.com/search/' + encodeURIComponent(kw) : '';
}

function watchCardHTML(a) {
  const cnt = a.n ? a.n + ' 个作品' : '库里还没作品';
  const id = a.new_id || a.dy_id || a.author;
  return `
      <div class="author-card watch-card" data-watch="${esc(a.author)}" title="点开：本地主页 + 抖音主页，然后从待更新里划掉">
        <img class="ava" src="/avatar/${encodeURIComponent(a.author)}.svg?v=${a.profile_at || 0}" alt="" />
        <div class="info">
          <div class="n">${esc(a.nickname || a.author)}</div>
          <div class="m">${a.follower ? fans(a.follower) + ' 粉丝 · ' : ''}${cnt}${id ? ' · ' + esc(id) : ''}</div>
        </div>
        <span class="tick wk" aria-hidden="true">›</span>
      </div>`;
}

/* 点一项：开线上主页（必须同步开，await 之后再 window.open 会被当弹窗拦）→
   从队列删 → 进本地作者主页。 */
function openWatchItem(author) {
  if (!author) return;
  const it = (S.watch || []).find((x) => x.author === author) || { author };
  const url = watchHomeUrl(it);
  if (url) {
    const w = window.open(url, '_blank');
    if (!w) toast('浏览器拦了新标签页', '手动打开：' + url, 12000);
  }
  post('/api/watch/remove', { author }).catch(() => {});
  S.watch = (S.watch || []).filter((x) => x.author !== author);
  syncWatchBtn();
  goAuthor(author);
}

function authorCardHTML(a) {
  // 按日期区间筛过：卡片上直接写「区间里几条 / 一共几条」，不然看到 n 是总数会以为筛错了
  const ranged = !!(AL.dfrom || AL.dto) && a.n;
  const cnt = ranged
    ? `<b class="win-n" title="所选日期区间内的作品数">区间 ${a.nwin || 0} 个</b> · 共 ${a.n} 个`
    : (a.n ? a.n + ' 个作品' : (a.img ? a.img + ' 张纯图' : '0 个作品'));
  return `
      <div class="author-card" data-author="${esc(a.author)}">
        <img class="ava" src="/avatar/${encodeURIComponent(a.author)}.svg?v=${a.profile_at || 0}" alt="" />
        <div class="info">
          <div class="n">${esc(a.nickname || a.author)}</div>
          <div class="m">${a.follower ? fans(a.follower) + ' 粉丝 · ' : ''}${cnt}${a.dy_id ? ' · ' + esc(a.dy_id) : ''}${a.secret ? '<span class="priv-tag" title="抖音私密账号：没关注看不到内容，接口显示 0 作品属正常">私密</span>' : ''}</div>
        </div>
        ${a.done ? '<span class="tick">已核对</span>'
          : (!a.n && a.img) ? '<span class="tick unk" title="只有图片、没有视频作品：点开作者页的「纯图」标签看">纯图</span>'
          : a.nf ? '<span class="tick bad" title="人工标记：查无此号，不再自动补全">人工查无</span>'
          : a.fail ? '<span class="tick bad rt" data-retry="1" title="' + esc(a.fail_reason || '')
            + ' · 点这里重试">待人工</span>'
          : a.review ? '<span class="tick wait rv-rt" data-rv-rt="1" title="'
            + esc((a.review_reason || '游客接口没查到') + ' · 点这里用登录接口复核') + '">待细查</span>'
          : '<span class="tick unk" data-claim="1" title="还没对上抖音号，点这里手填/搜索归档">未知 · 归档</span>'}
      </div>`;
}

/* 作者列表也按「过滤条件」存一份：从列表点进作者、再后退，同样不重刷 */
const AL_CACHE = new Map();

function saveAuthorsState() {
  if (S.mode !== 'authors' || !authorCache.length || RESTORE_LOCK) return;
  AL_CACHE.set(alQuery() || '', {
    cache: authorCache.slice(), offset: authorOffset,
    totalText: el.authorsTotal.textContent, top: el.viewAuthors.scrollTop,
    moreHidden: el.more2.hidden,
  });
  persistSoon();      // 顺手落 sessionStorage：刷新后按后退也能原样铺回来
}

async function showAuthors(reset = true) {
  if (el.more2.dataset.busy === '1') return;
  if (reset) authorOffset = 0;
  if (reset) el.authorGrid.innerHTML = '<div class="empty">加载中…</div>';
  el.more2.dataset.busy = '1';
  try {
    const qs = alQuery();
    // 时间基准跟着「时间用发布」开关走：日期区间 / 最近更新 / 作品数用的是同一个钟
    const tq = TSRC === 'name' ? '&tsrc=name' : '';
    const d = await api('/api/authors?limit=120&offset=' + authorOffset +
      (qs ? '&' + qs : '') + tq);
    const items = d.items || [];
    items.forEach(mergeLocalPatch);   // 轻保存过的改动优先，卡片别显示回旧号
    authorCache = reset ? items : authorCache.concat(items);
    el.authorsTotal.textContent = '共 ' + d.total + ' 位' + (alCount() || AL.kw ? '（已筛选）' : '') +
      ' · 已补全 ' + (d.filled != null ? d.filled : authorCache.filter((a) => a.done).length);
    if (reset) { refreshRepairBtn(); loadReview(); }
    const html = items.map(authorCardHTML).join('');
    if (reset) el.authorGrid.innerHTML = html;
    else el.authorGrid.insertAdjacentHTML('beforeend', html);
    authorOffset += items.length;
    el.more2.hidden = authorOffset >= d.total;
  } catch (e) {
    el.authorGrid.innerHTML = '<div class="empty">作者列表加载失败</div>';
  } finally {
    el.more2.dataset.busy = '0';
  }
}

el.authorGrid.addEventListener('click', async (e) => {
  const cl = e.target.closest('[data-claim]');
  if (cl) {
    // 点「未知 · 归档」= 打开人工补全，填昵称/抖音号，勾上改名就能把散落的作品合到一起
    e.stopPropagation();
    const c = cl.closest('.author-card');
    if (c) openEdit(c.dataset.author);
    return;
  }
  const rt = e.target.closest('[data-retry]');
  if (rt) {
    // 点「待人工」= 就地重试一次（走搜索，能对上号就自动改好）
    e.stopPropagation();
    const c = rt.closest('.author-card');
    if (!c || S.batchId) return;
    const author = c.dataset.author;
    rt.textContent = '重试中…';
    const d = await post('/api/dy/batch', { ...fillOpt(), authors: [author] }).catch(() => ({}));
    if (!d.ok) { rt.textContent = '待人工'; return toast(d.error || '重试失败'); }
    S.batchId = d.id;
    el.batchBar.hidden = false;
    el.bbFill.style.width = '0%';
    el.bbTxt.textContent = '重试资料 0/1';
    pollBatch(1);
    return;
  }
  const rv = e.target.closest('[data-rv-rt]');
  if (rv) {
    // 点「待细查」= 用**登录接口**单独复核这一个（游客接口本来就没查到它）
    e.stopPropagation();
    const c0 = rv.closest('.author-card');
    if (!c0 || S.batchId) return;
    const a0 = c0.dataset.author;
    rv.textContent = '复核中…';
    const d = await post('/api/dy/review/run',
      { authors: [a0], channel: 'login', gap: fillOpt().gap }).catch(() => ({}));
    if (!d.ok) { rv.textContent = '待细查'; return toast(d.error || '复核失败'); }
    S.batchId = d.id;
    el.batchBar.hidden = false;
    el.bbFill.style.width = '0%';
    el.bbTxt.textContent = '登录接口复核 0/1';
    pollBatch(1);
    return;
  }
  const c = e.target.closest('.author-card');
  if (c) goAuthor(c.dataset.author);
});
el.btnMoreAuthors.onclick = () => showAuthors(false);
el.sAuthors.onclick = (e) => {
  const c = e.target.closest('.author-card');
  if (c) goAuthor(c.dataset.author);
};

/* ══════════════════════════════════════════════════════════
   中键 / Ctrl(⌘)·Shift + 左键 → 在新标签页打开
   ══════════════════════════════════════════════════════════
   本站的「可点即跳」元素几乎都是 div / button（作品卡、作者卡、侧栏、面板按钮），
   浏览器不给它们原生的「中键新标签」。所以这里集中按 DOM 结构推「它会跳到哪」——
   只有这一处要维护，新增卡片只要沿用这些属性就自动支持：

     [data-go]              显式地址（logo 这种「行为不只是跳转」的也走这个）
     [data-sgo]             「找同源作者」里的「进主页」
     [data-author]          作者页（@作者 span / 作者卡 / 播放页头像按钮）
     .nav-item[data-mode]   侧栏：推荐 / 最新 / 点赞 / 作者 / 我的 …
     .card[data-id]         作品 → #/v/<id>

   推不出来就什么都不做 —— 点赞/收藏/删除/取关是操作不是跳转；纯图缩略图本身就是
   `<a href>`，浏览器原生就支持中键；抖音线上作品（id 以 `dy_` 开头）的快照只在内存里，
   没有能独立打开的地址，也不新开。 */
const MODE_HASH = {
  rec: '#/rec', new: '#/new', liked: '#/liked', fav: '#/fav',
  history: '#/history', authors: '#/authors', watch: '#/watch', me: '#/me/liked', cfg: '#/cfg',
  wall: '#/wall',
};

function navHashOf(t) {
  if (!t) return '';
  if (t.nodeType !== 1) t = t.parentElement || null;
  if (!t || !t.closest) return '';
  // ① 显式标记：「点它 = 去这个地址」
  const g = t.closest('[data-go]');
  if (g) return g.dataset.go || '';
  // ② 面板里的行内按钮（「进主页」）本身就是 button，必须在「按钮不算跳转」之前判
  const sgo = t.closest('[data-sgo]');
  if (sgo) return '#/author/' + encodeURIComponent(sgo.dataset.sgo || '');
  // ③ 操作按钮：取关 / 点赞 / 收藏 / 删除 / 挑素材…（它们的祖先里可能有 data-author）
  if (t.closest('[data-unfollow],[data-del],[data-liked],[data-fav],[data-pick]')) return '';
  // ④ 真链接交给浏览器（纯图缩略图：中键=新标签看图，右键=另存）
  if (t.closest('a[href]')) return '';
  // ④' 本地没档案的抖音作者：@作者 上挂的是线上主页地址，中键也照开
  const dyu = t.closest('[data-dy-user]');
  if (dyu && dyu.dataset.dyUser) return dyu.dataset.dyUser;
  // ⑤ 作者：@作者 名字、作者卡、播放页头像
  const at = t.closest('[data-author]');
  if (at && at.dataset.author) return '#/author/' + encodeURIComponent(at.dataset.author);
  // ⑥ 侧栏导航
  const nm = t.closest('.nav-item[data-mode]');
  if (nm) return MODE_HASH[nm.dataset.mode] || '';
  // ⑦ 其余按钮不做跳转（加载更多、搜索、清屏、各种开关）
  if (t.closest('button, input, select, textarea')) return '';
  // ⑧ 作品卡 → 播放页
  const card = t.closest('.card[data-id]');
  if (card) {
    const id = card.dataset.id || '';
    if (!id || id.startsWith('dy_')) return '';
    return '#/v/' + encodeURIComponent(id);
  }
  return '';
}

/* 新标签用绝对地址：本地路由只带 origin + pathname，不继承当前页的 #/query
   （`?from=dyu` 是油猴跳转的标记，新标签不需要）；`http(s)` 开头的原样打开（线上主页） */
function openNavNew(h) {
  const u = /^https?:/i.test(h) ? h : location.origin + location.pathname + h;
  const w = window.open(u, '_blank');
  if (w) { try { w.opener = null; } catch (e) { /* 跨源就算了 */ } }
}

/* 中键按下：Chrome 默认会进入「自动滚动」模式，可跳转的元素上先拦掉 */
document.addEventListener('mousedown', (e) => {
  if (e.button === 1 && navHashOf(e.target)) e.preventDefault();
}, true);

document.addEventListener('auxclick', (e) => {
  if (e.button !== 1) return;
  const h = navHashOf(e.target);
  if (!h) return;
  e.preventDefault();
  openNavNew(h);
});

/* Ctrl / ⌘ / Shift + 左键：拦在 capture 阶段，别让原来的 SPA 跳转也跟着跑一遍 */
document.addEventListener('click', (e) => {
  if (e.button !== 0 || !(e.ctrlKey || e.metaKey || e.shiftKey)) return;
  // 真链接（纯图缩略图 `<a href>`）交给浏览器：不 preventDefault，只掐掉冒泡，
  // 免得被页内放大（[data-pi]）拦下来 —— 带修饰键就是「我要新标签」
  if (e.target && e.target.closest && e.target.closest('a[href]') &&
      !e.target.closest('[data-go]')) {
    e.stopPropagation();
    return;
  }
  const h = navHashOf(e.target);
  if (!h) return;
  e.preventDefault();
  e.stopPropagation();
  openNavNew(h);
}, true);

/* ════════════════════════════════════════════════════════════
   播放页作者侧边栏（点头像弹出，模仿抖音的 /user 侧滑名片）
   ════════════════════════════════════════════════════════════
   点头像不再直接跳主页，而是从右滑出一张名片。上半部是紧凑的作者信息，
   **下半部作品列表占大头、可滚动、滚到底自动加载更多**。数据在打开时
   现取（/api/author/info + /api/items?mode=author），跟作者主页同源。

   两个刻意的口径（用户 2026-11-21）：
     · 换播放视频（滚轮/上下键/点列表里的作品）时**侧栏保持打开**，方便边看边翻；
     · 侧栏自己的滚动容器独立于播放页的 wheel 换视频（它在 body 下，不冒泡进 .play）。 */
let adAuthor = '';          // 当前侧边栏是哪个号（异步回填时防串号）
let adSeq = 0;              // 请求序号，快速连点头像时只认最后一次
let adFollowed = false;     // 侧边栏里的关注状态（本地，跟播放页头像 + 号同步）
const AD_PAGE = 18;         // 每页作品数（抖音侧栏一次露一屏多，滚到底续）
let adList = [];            // 已加载的作品
let adOffset = 0;           // 下一页偏移
let adMore = true;          // 还有没有下一页
let adLoading = false;      // 防重复加载
let adTotal = 0;            // 该号作品总数
let adSeekId = '';          // 打开时要定位到的作品 id：不在首屏就续拉分页直到载到它
let adNavOn = false;        // 侧栏已接管播放队列：播放下标走 adIdx（单作者顺序）
let adIdx = 0;              // 侧栏自己的播放下标，跟上层 S.idx 完全无关
let adBound = false;        // 上层是不是「这位作者的本地主页」（列表同源，才同步 S.idx 定位）

/* 上层是作者主页（S.mode==='author' 且同一个号、本地作品页签）时，侧栏列表跟上层是同一批
   作品，可以把上层 S.idx 也定位到当前这条，网格高亮/滚动跟着走。其它页（搜索/喜欢/推荐）
   列表跟侧栏不是一个东西，绝不动上层的 S.idx/S.list/S.playList。 */
function adUpperIsSameAuthor(author) {
  return S.mode === 'author' && S.authorTab === 'local' && S.author === author;
}
/* 侧栏切视频后：同源时把上层 S.idx 按 id 定位到当前作品（只改指针，不改列表内容）。 */
function adSyncUpperIdx() {
  if (!adNavOn || !adBound) return;
  const cur = curItem();
  if (!cur || !cur.id) return;
  const base = S.playList || S.list;
  const j = base.findIndex((x) => String(x.id) === String(cur.id));
  if (j >= 0) S.idx = j;
}

/* 当前播放队列：侧栏开着、且已确认"当前在播"这条在 adList 里时，改用侧栏这位作者的
   adList —— 于是滚轮/上下键/拖拽/自动连播都按侧栏的单作者顺序翻，而不是上层的
   搜索/喜欢列表顺序。adNavOn 只在 adSyncCurrent 对齐好 adIdx 后才置位（见下）。
   ★ 侧栏用 adIdx 独立下标：S.idx / S.list / S.playList 是上层列表的私有状态，
     侧栏切换播放一律不碰，关掉侧栏后上层还停在打开前的那条。 */
function playListNow() {
  return (adNavOn && adList.length) ? adList : (S.playList || S.list);
}

function openAuthorDrawer(author) {
  author = String(author || '').trim();
  if (!author || !el.authorDrawer) return;
  const changed = adAuthor !== author;
  adNavOn = false;   // 重新对齐：等 adList 载到当前在播那条再切到单作者队列
  adBound = adUpperIsSameAuthor(author);   // 上层是这位作者的本地主页才绑定定位
  adAuthor = author;
  const seq = ++adSeq;
  el.authorDrawer.hidden = false;
  document.body.classList.add('ad-open');   // 播放区缩窄让位（控件照常显示）
  el.adTop.innerHTML = '<div class="adrawer-sk">正在读取作者资料…</div>';
  el.adWorks.innerHTML = '<div class="adrawer-sk">正在读取作品…</div>';
  // 关注初值：从列表/当前作品带过来的快照（资料接口会给出权威值再覆盖）
  const cur = S.list.find((x) => x.author === author) || curItem() || {};
  adFollowed = !!(cur.followed || S.follow.some((x) => x.author === author));
  // 换号才重置分页；同一个号再打开保留已加载的列表
  if (changed || !adList.length) { adList = []; adOffset = 0; adMore = true; adTotal = 0; }
  adLoading = false;

  api('/api/author/info?author=' + encodeURIComponent(author))
    .catch(() => null)
    .then((info) => {
      if (seq !== adSeq || adAuthor !== author || el.authorDrawer.hidden) return;
      renderAdTop(info, author);
      if (!adList.length) {
        // 首屏：记住当前在播的作品，分页会续拉到包含它，再滚过去（用户在列表底部打开也能定位）
        const now = curItem();
        adSeekId = (now && now.author === author && now.id) ? String(now.id) : '';
        adLoadMore(seq, author, info);
      } else {
        renderAdWorks(info);
        adSyncCurrent();
      }
    });
}

/* 分页拉作品：/api/items 的 offset 语义跟主列表一致（跳过前 N 条）。
   一次 AD_PAGE，滚到底再拉下一页；同一账号用 adOffset 累加，切号由 open 重置。 */
async function adLoadMore(seq, author, info) {
  if (adLoading || !adMore) return;
  adLoading = true;
  let keepSeeking = false;
  try {
    const srt = adSort();
    const q = new URLSearchParams({
      mode: 'author', author, scope: 'all', limit: String(AD_PAGE),
      offset: String(adOffset), sort: srt, dir: dirOf('videos', srt),
    });
    const d = await api('/api/items?' + q.toString());
    if (seq !== adSeq || adAuthor !== author || el.authorDrawer.hidden) return;
    const items = d.items || [];
    adTotal = Number(d.total) || items.length;
    adList = adList.concat(items);
    adOffset += items.length;
    adMore = items.length >= AD_PAGE && adOffset < adTotal;
    renderAdWorks(info || { own: adTotal });
    adSyncCurrent();   // 每拉一页就试着定位（首屏在底部打开也能滚到当前那条）
    // 当前在播那条还没载进来、且还有下一页 → 继续拉，直到能定位为止
    keepSeeking = !!(adSeekId && adMore &&
      !adList.some((x) => String(x.id) === String(adSeekId)));
    if (!keepSeeking) adSeekId = '';
  } catch (e) {
    adSeekId = '';
    if (seq === adSeq && adAuthor === author && !el.authorDrawer.hidden) {
      el.adWorks.innerHTML = '<div class="adrawer-err">作品读取失败：' +
        esc(String((e && e.message) || e)) + '</div>';
    }
  } finally {
    adLoading = false;
  }
  if (keepSeeking) adLoadMore(seq, author, info);
}

/* 顶部作者卡：作品列表上方只留昵称 + 抖音号，统计（关注/粉丝/获赞）一行小字靠左；
   右边只放一个放大的「关注」按钮。点昵称/抖音号 = 进本地主页；点统计行 = 抖音打开
   （只绑点击事件、不改任何视觉——用户 2026-11-21 明确「不改造原有 UI、不要多余文字」）。 */
function renderAdTop(info, author) {
  const it = info || {};
  const name = showName(it) === '未知作者' ? author : showName(it);
  const dyid = (it.new_id || '').trim() || (it.show_dy || '').trim()
    || (it.dy_id || '').trim() || author;
  const statHTML = [
    ['关注', bigNum(it.following)], ['粉丝', bigNum(it.follower)], ['获赞', bigNum(it.likes)],
  ].map(([k, v], i) =>
    `${i ? '<i class="ad-div"></i>' : ''}<span class="ad-stat"><b>${esc(v)}</b>${k}</span>`
  ).join('');
  const followed = info && typeof it.followed === 'boolean' ? it.followed : adFollowed;
  adFollowed = !!followed;
  // 抖音线上主页：统计行（整行可点）与「抖音打开」按钮共用同一条链接
  const dyUrl = it.sec_uid ? 'https://www.douyin.com/user/' + it.sec_uid
    : (dyid && !/^\d+$/.test(dyid) ? 'https://www.douyin.com/user/' + encodeURIComponent(dyid) : '');
  const openDy = () => { if (dyUrl) window.open(dyUrl, '_blank'); };

  el.adTop.innerHTML = `<div class="ad-top">
    <div class="ad-hd">
      <div class="ad-left">
        <div class="ad-nick" id="adNick" title="进入本地主页">${esc(name)}${it.verify
          ? `<span class="ad-verify" title="${esc(it.verify)}">${esc(it.verify)}</span>` : ''}</div>
        <div class="ad-dy" id="adDy" title="进入本地主页">抖音号 <b>${esc(dyid)}</b></div>
      </div>
      <div class="ad-right">
        <button class="ad-btn follow ${followed ? 'on' : ''}" id="adFollow">${
          followed ? '✓ 已关注' : '+ 关注'}</button>
      </div>
    </div>
    <div class="ad-stats" id="adStats">${statHTML}</div>
  </div>`;

  const f = $('#adFollow');
  if (f) f.onclick = () => {
    toggleFollow(author);
    adFollowed = !adFollowed;
    f.classList.toggle('on', adFollowed);
    f.textContent = adFollowed ? '✓ 已关注' : '+ 关注';
  };
  // 点昵称 / 抖音号 → 进本地主页（侧栏关掉再跳，避免盖在新页面上）；
  // 正在播这位作者的作品时带上作品 id，主页会定位到那一条
  const go = () => {
    const cur = curItem();
    const fid = (cur && String(cur.author) === String(author) && !cur._ext && !cur._dy)
      ? String(cur.id || '') : '';
    closeAuthorDrawer(); goAuthor(author, false, fid);
  };
  const n = $('#adNick'); if (n) n.onclick = go;
  const dyEl = $('#adDy'); if (dyEl) dyEl.onclick = go;
  const st = $('#adStats'); if (st && dyUrl) st.onclick = openDy;
}

/* 作品列表：三列网格，滚到底自动加载下一页。
   点一格 → 只切播放那条、**侧栏保持打开**（用户要边看边翻）；封面走本地 /thumb。 */
function renderAdWorks(info) {
  const total = (info && (info.own || info.works)) || adTotal || adList.length;
  if (!adList.length) {
    el.adWorks.innerHTML = '<div class="ad-empty">这个号在本地还没有作品，先在播放页「存入本地库」存几条</div>';
    return;
  }
  const cells = adList.map((x) => {
    const cover = x._dy || x._ext ? (x.cover || '') : '/thumb/' + encodeURIComponent(x.id);
    const cur = curItem();
    const isCur = cur && String(cur.id) === String(x.id);
    return `<div class="ad-cell${isCur ? ' cur' : ''}" data-id="${esc(x.id)}" title="${esc(titleOf(x) || x.name || '')}">
      ${cover ? `<img loading="lazy" src="${esc(cover)}" alt="" ${x._dy ? 'referrerpolicy="no-referrer"' : ''}/>` : ''}
      <span class="ad-play"><svg class="i"><use href="#i-play"/></svg>${x.kind === 'img' || (x.imgs || []).length ? '图文' : ''}</span>
      <span class="ad-now"><svg class="i"><use href="#i-play"/></svg>播放中</span>
    </div>`;
  }).join('');
  const foot = adMore
    ? '<div class="ad-more" id="adMoreTip">往下滚动加载更多…</div>'
    : `<div class="ad-end">已显示全部 ${adList.length} 条</div>`;
  el.adWorks.innerHTML = `<div class="ad-sec-t">作品 <small>本地库 ${total} 条 · 已载入 ${adList.length}</small>
    ${adSortHTML()}</div>
    <div class="ad-grid">${cells}</div>${foot}`;
  $$('.ad-cell', el.adWorks).forEach((c) => {
    c.onclick = () => {
      // 侧栏不关：边看边翻。直接在侧栏的 adList 里定位下标——S.idx 与播放队列
      // (playListNow()=adList) 保持同一套下标，滚轮/上下键接着按单作者顺序翻。
      const j = adList.findIndex((x) => String(x.id) === String(c.dataset.id));
      if (j < 0) return;
      // 只动侧栏自己的下标；上层的 S.idx / S.list / S.playList 一概不碰
      adIdx = j;
      adNavOn = true;
      showFeed(adIdx);
      adSyncCurrent();
    };
  });

  // 作品列表的排序下拉（主页那套方案）：每次 renderAdWorks 重建后重绑。
  // 侧栏是独立 DOM、不走全局 bindSortSel，这里单绑；改排序 = 从头重拉并保住当前在播那条。
  const dd = $('.sort-dd', el.adWorks);
  if (dd) {
    const trig = $('.sort-dd-trig', dd);
    const menu = $('.sort-dd-menu', dd);
    trig.onclick = (e) => {
      e.stopPropagation();
      const open = menu.hidden;
      $$('.sort-dd-menu').forEach((m) => { m.hidden = true; });
      menu.hidden = !open;
    };
    $$('.sort-dd-opt', menu).forEach((opt) => {
      opt.onclick = (e) => {
        e.stopPropagation();
        const v = opt.dataset.v;
        menu.hidden = true;
        if (v === adSort()) flipDir('videos', v);     // 再点当前项：倒序（写主页 videos 方向）
        else setSort('videos', v);                     // 换排序项：写主页 videos 排序值，主页侧栏同步
        adReloadWorks();                              // 从头重拉（保住当前在播那条）
      };
    });
  }
}

/* 排序变更后：清空分页从头按新序拉，并让列表重新定位到当前在播的那条。
   视频本身不切（adIdx 由 adSyncCurrent 重新对齐到新序），上层列表一概不碰。 */
function adReloadWorks() {
  if (!el.authorDrawer || el.authorDrawer.hidden || !adAuthor) return;
  const now = curItem();
  adSeekId = (now && String(now.author) === String(adAuthor) && now.id) ? String(now.id) : '';
  adNavOn = false;                       // 重排后重新对齐 adIdx
  adList = []; adOffset = 0; adMore = true; adTotal = 0; adLoading = false;
  const seq = ++adSeq;
  el.adWorks.innerHTML = '<div class="adrawer-sk">正在按新排序读取作品…</div>';
  // info 沿用侧栏顶部已渲染的：只需重新拉列表，不必再取一次作者资料
  const info = S.authorInfo && String(S.author) === String(adAuthor) ? S.authorInfo : null;
  api('/api/author/info?author=' + encodeURIComponent(adAuthor))
    .catch(() => null)
    .then((d) => adLoadMore(seq, adAuthor, d || info));
}

function closeAuthorDrawer() {
  if (!el.authorDrawer || el.authorDrawer.hidden) return;
  /* ★ 只收侧栏、不碰上层：侧栏用的是独立 adIdx/adList，上层的 S.idx / S.list /
     S.playList 从打开到关闭一个字段都没动过（绑定模式下 S.idx 已由 adSyncUpperIdx
     按 id 定位到同一条，那也是上层作者主页自己的位置）。
     绝不 unshift / renderGrid / 清 S.playList —— 那些都会污染上层列表。 */
  adNavOn = false;
  adBound = false;
  el.authorDrawer.hidden = true;
  document.body.classList.remove('ad-open');   // 播放区回满宽
  adAuthor = '';
  adSeq++;
  adList = []; adOffset = 0; adMore = true; adLoading = false; adSeekId = ''; adIdx = 0;
}

/* 作品区滚到底自动加载下一页。滚动容器 = #adWorks（顶部信息固定不滚）。
   用 passive + rAF 节流，避免滚动卡顿；只有确实滚到接近底部才拉。 */
let adScrollTick = 0;
if (el.authorDrawer) {
  const sc = el.adWorks;
  if (sc) sc.addEventListener('scroll', () => {
    if (adScrollTick) return;
    adScrollTick = requestAnimationFrame(() => {
      adScrollTick = 0;
      if (!adMore || adLoading || !adList.length) return;
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 160) {
        adLoadMore(adSeq, adAuthor, { own: adTotal });
      }
    });
  }, { passive: true });
}

/* 播放内容自动定位：换视频后，若当前作品就在侧栏已加载的列表里，高亮并把列表滚到它。
   滚轮 / 上下键 / 点列表格子换视频都会走到这里——侧栏保持打开，视野跟着播放走。 */
function adSyncCurrent() {
  if (!el.authorDrawer || el.authorDrawer.hidden || !adList.length) return;
  if (!adNavOn) {
    // 首次对齐：优先用 adSeekId（要定位到的那条），没有就退回上层队列当前项。
    // 首开侧栏时 adSeekId 就是上层当前播的那条，两者一致；排序重排后 adSeekId
    // 是侧栏当前播的那条（可能跟上层不同），用它才不会定位错。
    const baseCur = (S.playList || S.list)[S.idx] || {};
    const seek = adSeekId || baseCur.id;
    if (!seek) return;
    const j = adList.findIndex((x) => String(x.id) === String(seek));
    if (j < 0) return;              // 当前这条还没载进 adList，等下一页再对齐
    adIdx = j;                      // 只动侧栏下标；S.idx / S.playList 不碰
    adNavOn = true;
  }
  const cur = curItem();
  if (!cur || !cur.id) return;
  const cells = $$('.ad-cell', el.adWorks);
  let hit = null;
  cells.forEach((n) => {
    const on = String(n.dataset.id) === String(cur.id);
    n.classList.toggle('cur', on);
    if (on) hit = n;
  });
  if (hit && el.adWorks) {
    const c = el.adWorks, r = hit.getBoundingClientRect(), cr = c.getBoundingClientRect();
    // 只在格子不在可视区时才滚（避免每次换视频都把列表顶一下）
    if (r.top < cr.top + 4 || r.bottom > cr.bottom - 4) {
      c.scrollTop += (r.top - cr.top) - (cr.height - r.height) / 2;
    }
  }
}

/* 遮罩 / 关闭按钮：只认带 data-adclose 的（面板内部按钮各自绑 onclick，不冒泡到这里误关） */
if (el.authorDrawer) {
  el.authorDrawer.addEventListener('click', (e) => {
    if (e.target.closest('[data-adclose]')) closeAuthorDrawer();
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && el.authorDrawer && !el.authorDrawer.hidden) closeAuthorDrawer();
});

function goAuthor(name, keep, focusId) {
  if (!name) return;
  // 播放页里点作者卡 / 昵称：先把播放页那条历史退掉，落地后再跳（否则会留下两条同号地址）
  if (S.playing) { settleBack(() => goAuthor(name, keep, focusId)); return; }
  el.q.value = '';
  el.qClear.hidden = true;
  S.author = name;
  S.mode = 'author';
  S.dyw = null;
  // 从搜索结果卡片的 @作者 或播放页昵称点进来：记下那条作品，铺好列表后定位过去
  S.authorFocus = focusId ? String(focusId) : '';
  // 头部资料跟着号走：清掉上一个号的资料，切号立刻换人
  S.authorInfo = null;
  S.sigHistView = '';
  if (typeof closeSigHist === 'function') closeSigHist();
  if (!keep) {
    // 换了人（真正换主页）才清：归属筛选、作品过滤、筛选面板、本地/抖音页签
    // 不串号，否则把 A 号的「仅本号」带到 B 号头上
    S.authorScope = 'all';
    S.authorMark = '';
    S.authorColl = '';
    S.authorTab = 'local';
    S.authorFname = '';
    S.authorRoot = '';
    // 筛选条件同样不串号（否则点进下一个作者可能只剩「3 条」，看着像丢作品）
    S.authorF = Object.assign({}, AF_DEF);
    S.afOpen = false;
  }
  // keep = 同人异号切换（下拉框换号）：上面这些筛选选项全部保持，只换号本身
  el.navs.forEach((b) => b.classList.remove('is-on'));
  setSeg('grid');
  showPage('grid');
  presencePing();            // 进了作者主页：立刻登记（油猴「投给」主列表能看到）
  loadAuthorInfo();          // 头部资料独立取，列表空了也照常显示
  loadList(true).then(() => {
    renderGrid();
    syncHash('push');
    const fid = S.authorFocus;
    if (fid && S.mode === 'author' && S.author === name && (S.authorTab || 'local') === 'local') {
      locateAuthorCard(fid);
    }
  });
  if (S.authorTab === 'img') loadPureImgs(false);   // 同人异号切换保住「纯图」页签
}

/* 进作者主页后定位到指定作品：滚到视野中间并闪一下红框。
   列表按当前排序分页取（一次 60 条），目标不在第一页就继续往后拉，直到载到它。
   用户在定位途中换了页 / 换了人 / 换了筛选（listSeq 变了）就悄悄作废。 */
async function locateAuthorCard(id) {
  id = String(id || '');
  if (!id || S.mode !== 'author') return;
  const who = S.author;
  const stillHere = () => S.mode === 'author' && S.author === who &&
    (S.authorTab || 'local') === 'local' && S.authorFocus === id;
  const has = () => (S.list || []).some((x) => x && String(x.id) === id);
  if (!has() && S.list.length < S.total) toast('正在定位到对应作品…', 2500);
  let guard = 0;
  while (stillHere() && !S.listErr && !has() && S.list.length < S.total && guard++ < 40) {
    const before = S.list.length;
    await loadList(false);      // 注意 loadList 自己会 ++S.listSeq，这里只认 authorFocus 令牌
    if (S.list.length === before) break;
  }
  if (!stillHere()) return;     // 途中换页 / 换人 / 换筛选 → 作废
  S.authorFocus = '';
  if (!has()) return;
  renderGrid();
  requestAnimationFrame(() => {
    if (S.mode !== 'author' || S.author !== who) return;
    const c = cardElById(id);
    if (!c) return;
    c.scrollIntoView({ block: 'center' });
    c.classList.add('pin-flash');
    setTimeout(() => c.classList.remove('pin-flash'), 1600);
    savePageState();       // 后退回来时停在这条的位置
  });
}

/* 作者页头部资料：/api/author/info。独立于作品列表 —— 「仅本号」筛出 0 条、
   切到没作品的关联号，头部都照常显示这个号自己的资料（空账号也有「待抓取」提示） */
async function loadAuthorInfo() {
  const who = S.author;
  if (!who || S.mode !== 'author') return;
  const d = await api('/api/author/info?author=' + encodeURIComponent(who)).catch(() => null);
  if (!d || S.mode !== 'author' || S.author !== who) return;   // 人已经切走了
  S.authorInfo = d;
  mergeLocalPatch(d);           // 轻保存过的本地值优先，刷新后头部也不会变回旧号
  presencePing();               // 昵称到了补报一次（油猴列表显示昵称）
  if (S.mode === 'author' && S.author === who) renderGrid();
}

/* ───────────── 加关联账号（人工补全弹窗里的 ＋） ───────────── */
function openLinkAdd() {
  // 从作者列表页打开人工补全时 editAuthor 才是目标作者；主页上则就是 S.author
  const who = editAuthor || S.author;
  if (!who) return toast('先选一个作者');
  el.lAuthor.textContent = who;
  el.lId.value = '';
  if (el.lHome) el.lHome.value = '';
  el.lErr.textContent = '';
  el.lStatus.textContent = '';
  el.lStatus.className = 'm-status';
  el.linkModal.hidden = false;
  setTimeout(() => (el.lHome || el.lId) && (el.lHome || el.lId).focus(), 50);
}

async function saveLink() {
  const who = el.lAuthor.textContent || S.author;
  const nid = (el.lId.value || '').trim();
  const url = el.lHome ? el.lHome.value.trim() : '';
  if (!who) { el.lErr.textContent = '没有目标作者'; return; }
  if (!nid && !url) { el.lErr.textContent = '填抖音号，或粘主页链接'; return; }
  el.lErr.textContent = '';
  el.lSave.disabled = true;
  el.lSave.textContent = url && !nid ? '按链接关联中…' : '关联中…';
  // 填了主页链接就不用填号：后端从链接拿 sec_uid → 主页接口直接拿号，
  // 不搜抖音号、不吃搜索配额，也不会按号搜到「叫这个搜索词的另一个人」
  const body = url && !nid ? { author: who, url } : { author: who, id: nid };
  const d = await post('/api/dy/author/link', body)
    .catch((e) => ({ ok: false, error: String(e) }));
  el.lSave.disabled = false;
  el.lSave.textContent = '关联并抓资料';
  if (!d.ok) { el.lErr.textContent = d.error || '关联失败'; return; }
  el.lStatus.textContent = d.note || '已关联';
  toast(d.note || '已关联');
  linksCache = { author: '', data: null };   // 关联变了，chips 缓存全部作废
  loadLinks(true);
  loadAuthorInfo();
  setTimeout(() => { el.linkModal.hidden = true; }, 1200);
}
el.lSave.onclick = saveLink;
el.linkModal.onclick = (e) => {
  if (e.target.closest('[data-lclose]')) el.linkModal.hidden = true;
};
el.lId.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveLink(); });
if (el.lHome) el.lHome.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveLink(); });

/* ══════════════════════════════════════════════════════════
   搜索
   ══════════════════════════════════════════════════════════ */
let qTimer = 0;
// 不传 nav = 让 syncHash 自己判：从别的页第一次搜进「搜索页」进历史，
// 之后同一次搜索里改词只替换地址栏（一个搜索会话在历史里只占一条）
function runSearch(v) {
  v = (v || '').trim();
  if (!v) return goMode('rec');
  goMode('search', { q: v });
}
el.q.addEventListener('input', () => {
  const v = el.q.value.trim();
  el.qClear.hidden = !v;
  clearTimeout(qTimer);
  // 图搜页里把关键词删干净：先别跳回首页（多半是想「只看画面」），
  // 结果留着，真要重搜再按回车 / 点搜索。
  if (!v && S.mode === 'search' && S.imgKey) return;
  // 语义搜画面每次要 1~4 秒（编码 + 可能建索引）：不能跟着打字每 300ms 跑一次，
  // 改词的时候先停在原地，写完按回车 / 点放大镜才发。
  if (S.mode === 'search' && S.searchMode === 'sem') return;
  qTimer = setTimeout(() => runSearch(v), 300);
});
el.q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { clearTimeout(qTimer); runSearch(el.q.value); }
  // Esc 不在这处理：统一走 escCloseTop（搜索页 = 返回上一页；别的页 = 清掉输入）
});
el.qClear.onclick = () => {
  el.q.value = '';
  el.qClear.hidden = true;
  // 图搜页里这颗 ✕ 清的是「图 + 文」里的关键词，结果页别跟着关掉
  if (S.mode === 'search' && S.imgKey) return;
  goMode('rec');
};
el.qGo.onclick = () => runSearch(el.q.value);

/* ══════════ 把图片拖进搜索框 = 以图搜库 ══════════
   搜索框里有字就是「图 + 文」综合查询：后端拿画面找相似、拿关键词匹配标题/作者/抖音号，
   两边都对上的排最前（详见 app.py frame_search）。也支持在框里 Ctrl+V 粘贴截图 ——
   大家多半是截一张图直接粘，比存成文件再拖快。 */
const IMG_MIME = /^image\/(jpeg|png|webp|gif|bmp)$/i;
let imgSearchBusy = false;

function fileToDataURL(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result || ''));
    fr.onerror = () => rej(fr.error || new Error('读图失败'));
    fr.readAsDataURL(file);
  });
}

function dtHasFiles(e) {
  const t = e.dataTransfer && e.dataTransfer.types;
  return !!t && Array.from(t).indexOf('Files') >= 0;
}

/* 一张图 → 结果页。q 取搜索框当前内容（空 = 纯图搜）。 */
async function searchByImage(dataUrl, srcName) {
  if (imgSearchBusy) return;
  if (!dataUrl) return toast('读不出这张图');
  imgSearchBusy = true;
  const q = (el.q.value || '').trim();
  const oldTxt = el.qGo.textContent;
  el.qGo.textContent = '识别中…';
  el.qGo.disabled = true;
  el.qWrap.classList.add('busy');
  toast(q ? `按这张图 + 「${q}」在全库找…` : '按这张图在全库找相似…', 12000);
  try {
    const r = await post('/api/frame/search', { data: dataUrl, q });
    if (!r || !r.ok) { toast((r && r.error) || '识别失败', 6000); return; }
    if (!r.items || !r.items.length) {
      toast(q ? '库里没找到同时符合画面和关键词的作品' : '库里没找到相似的画面');
      return;
    }
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    IMGQ.set(token, {
      qimg: r.qimg || dataUrl, n: r.n, unmatched: r.unmatched || 0,
      ms: r.ms || 0, engine: r.engine_ms || 0, items: r.items, idx: r.idx || null,
      q: r.q || '', counts: r.counts || null, sem_error: r.sem_error || '',
      src: srcName || '',
      // 第二枪凭这个 token 回服务端取回同一张图（见 imgRefresh）
      stok: r.token || '', vid: r.vid || '',
      need_refresh: !!r.need_refresh, added: r.added || 0,
    });
    imgqSave();
    el.q.value = r.q || '';
    el.qClear.hidden = !el.q.value;
    const go = () => { hideToast(); goMode('search', { img: token, q: r.q || '', tab: 'all' }); };
    // 从播放页拖图进来：先把播放页那条历史退掉，别在栈里留一条同号的地址
    if (S.playing) settleBack(go); else go();
  } catch (e) {
    toast('识别失败：' + (e.message || e), 6000);
  } finally {
    imgSearchBusy = false;
    el.qGo.textContent = oldTxt;
    el.qGo.disabled = false;
    el.qWrap.classList.remove('busy');
  }
}

// 拖到搜索框上 = 松手就搜。dragDepth 是为了子元素之间的 enter/leave 不闪
let dragDepth = 0;
el.qWrap.addEventListener('dragenter', (e) => {
  if (!dtHasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  el.qWrap.classList.add('drop-img');
});
el.qWrap.addEventListener('dragover', (e) => {
  if (!dtHasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
el.qWrap.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) el.qWrap.classList.remove('drop-img');
});
el.qWrap.addEventListener('drop', async (e) => {
  dragDepth = 0;
  el.qWrap.classList.remove('drop-img');
  if (!dtHasFiles(e)) return;
  e.preventDefault();                     // 别让浏览器把这张图当成「打开文件」
  const f = [...(e.dataTransfer.files || [])].find((x) => IMG_MIME.test(x.type || ''));
  if (!f) return toast('拖进来的不是图片（支持 jpg / png / webp / gif / bmp）');
  await searchByImage(await fileToDataURL(f), f.name);
});
// 拖到页面别处：拦下来，别让 Chrome 直接打开那张图（会把当前页面顶掉）
window.addEventListener('dragover', (e) => { if (dtHasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => { if (dtHasFiles(e)) e.preventDefault(); });

el.q.addEventListener('paste', async (e) => {
  const items = [...((e.clipboardData && e.clipboardData.items) || [])];
  const it = items.find((x) => x.kind === 'file' && IMG_MIME.test(x.type || ''));
  if (!it) return;                        // 粘的是文字：照常走默认
  const f = it.getAsFile();
  if (!f) return;
  e.preventDefault();
  await searchByImage(await fileToDataURL(f), '剪贴板图片');
});

// 搜索框左边那颗「以图搜」：点开选一张图，走跟拖图完全相同的流程
el.qImg.onclick = () => el.qFile.click();
el.qFile.onchange = async () => {
  const f = el.qFile.files && el.qFile.files[0];
  el.qFile.value = '';                    // 同一张图连选两次也能触发
  if (!f) return;
  await searchByImage(await fileToDataURL(f), f.name);
};

/* ───────────── 识别画面结果页：查询图上的「重新裁剪 / 重新搜索」 ─────────────
   结果页顶部那张缩略图（.imgq-thumb）就是这次拿去搜的查询图。鼠标移上去出两颗按钮：
     · 重新裁剪 → 弹窗里看原图、拖一个框只留想找的局部 → 裁完直接再搜一次
     · 重新搜索 → 同一张图原样再搜（刚归档的补进索引后，用它把结果刷新一遍）
   两条最后都走 searchByImage()：和拖图 / 粘贴 / 播放页「识别画面」同一条路，
   所以忙碌提示、没搜到的提示、跳到新结果页都是同一套。 */
function bindImgqTools(im) {
  const box = $('.imgq-tools', el.gridHead);
  if (!box) return;
  $('[data-iq="crop"]', box).onclick = () => openImgqCrop(im);
  $('[data-iq="search"]', box).onclick = () => imgqResearch(im);
}

/* 查询图 → dataURL。结果页的图是本站 /frameq/ 下的文件（同源，可以直接画进 canvas）；
   本来就是 dataURL 的原样用。长边压到 1280，和 snapFrame 截帧一个规格。 */
async function imgqDataUrl(src) {
  if (!src) return '';
  if (src.startsWith('data:')) return src;
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('查询图读不出来'));
    i.src = src;
  });
  return imgqShot(img, 0, 0, img.naturalWidth, img.naturalHeight);
}

function imgqShot(img, sx, sy, sw, sh) {
  const k = Math.min(1, 1280 / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * k));
  c.height = Math.max(1, Math.round(sh * k));
  c.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.88);
}

async function imgqResearch(im) {
  if (imgSearchBusy) return toast('正在识别，稍等一下');
  try {
    const data = await imgqDataUrl((im && im.qimg) || '');
    if (!data) return toast('这次识别没有留下查询图，重新点一次「识别画面」');
    await searchByImage(data, '重新搜索');
  } catch (e) {
    toast('重新搜索失败：' + ((e && e.message) || e), 6000);
  }
}

/* 裁剪框：位置和大小都存成相对整张图的比例（0~1），窗口大小变了也还对得上 */
let cropSel = null;        // {x,y,w,h}
let cropDrag = null;       // {mode:'draw'|'move', x0,y0, base}
const CROP_MIN = 48;       // 太小的块搜不准：长宽各至少 48 像素

function cropPt(e) {
  const r = el.cropStage.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width))),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / Math.max(1, r.height))),
  };
}

function cropInside(p) {
  const s = cropSel;
  return !!s && p.x >= s.x && p.x <= s.x + s.w && p.y >= s.y && p.y <= s.y + s.h;
}

function cropPaint() {
  const s = cropSel;
  const im = el.cropImg;
  const w = s ? Math.round(s.w * im.naturalWidth) : 0;
  const h = s ? Math.round(s.h * im.naturalHeight) : 0;
  el.cropRect.hidden = !s;
  el.cropHint.hidden = !!s;
  if (s) {
    el.cropRect.style.left = (s.x * 100) + '%';
    el.cropRect.style.top = (s.y * 100) + '%';
    el.cropRect.style.width = (s.w * 100) + '%';
    el.cropRect.style.height = (s.h * 100) + '%';
  }
  const ok = !!s && w >= CROP_MIN && h >= CROP_MIN;
  el.cropSize.textContent = !im.naturalWidth ? '正在加载原图…'
    : s ? `已选 ${w} × ${h} 像素${ok ? '' : '（太小，拉大一点）'}` : '还没有选区域：在图上按住鼠标拖一个框';
  el.cropGo.disabled = !ok;
}

function openImgqCrop(im) {
  const src = (im && im.qimg) || '';
  if (!src) return toast('这次识别没有留下查询图，重新点一次「识别画面」');
  if (imgSearchBusy) return toast('正在识别，稍等一下');
  cropSel = null;
  cropDrag = null;
  el.cropRect.hidden = true;
  el.cropHint.hidden = false;
  el.cropStage.style.cursor = 'crosshair';
  el.cropModal.hidden = false;
  cropPaint();
  el.cropImg.src = src;      // 每次都重新赋值：上一次的 onload/onerror 也换成这一次的
  el.cropImg.onload = cropPaint;
  el.cropImg.onerror = () => {
    closeImgqCrop();
    toast('查询图读不出来，重新点一次「识别画面」');
  };
}

function closeImgqCrop() {
  el.cropModal.hidden = true;
  cropDrag = null;
}

el.cropStage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !el.cropImg.naturalWidth) return;
  e.preventDefault();
  const p = cropPt(e);
  const move = cropInside(p);
  // 框里按下 = 挪这个框；框外按下 = 从这一点重新画一个
  cropDrag = move ? { mode: 'move', x0: p.x, y0: p.y, base: Object.assign({}, cropSel) }
    : { mode: 'draw', x0: p.x, y0: p.y };
  if (!move) cropSel = { x: p.x, y: p.y, w: 0, h: 0 };
  try { el.cropStage.setPointerCapture(e.pointerId); } catch (err) {}
  cropPaint();
});
el.cropStage.addEventListener('pointermove', (e) => {
  const p = cropPt(e);
  if (!cropDrag) {
    // 只是划过：在框里就提示「可以拖动」
    el.cropStage.style.cursor = cropInside(p) ? 'move' : 'crosshair';
    return;
  }
  if (cropDrag.mode === 'draw') {
    cropSel = {
      x: Math.min(cropDrag.x0, p.x), y: Math.min(cropDrag.y0, p.y),
      w: Math.abs(p.x - cropDrag.x0), h: Math.abs(p.y - cropDrag.y0),
    };
  } else {
    const b = cropDrag.base;
    cropSel = Object.assign({}, b, {
      x: Math.min(1 - b.w, Math.max(0, b.x + p.x - cropDrag.x0)),
      y: Math.min(1 - b.h, Math.max(0, b.y + p.y - cropDrag.y0)),
    });
  }
  cropPaint();
});
function cropEnd() {
  if (!cropDrag) return;
  cropDrag = null;
  const im = el.cropImg;
  const area = cropSel ? cropSel.w * im.naturalWidth * cropSel.h * im.naturalHeight : 0;
  // 点一下就松开（没拖出框）不算错；真拖了但太小的提示一句
  if (cropSel && (cropSel.w * im.naturalWidth < CROP_MIN || cropSel.h * im.naturalHeight < CROP_MIN)) {
    const tiny = area < 144;
    cropSel = null;
    if (!tiny) toast(`框太小了，拉大一点再搜（长宽各至少 ${CROP_MIN} 像素）`);
  }
  cropPaint();
}
el.cropStage.addEventListener('pointerup', cropEnd);
el.cropStage.addEventListener('pointercancel', cropEnd);
el.cropReset.onclick = () => { cropSel = null; cropDrag = null; cropPaint(); };
el.cropModal.addEventListener('click', (e) => {
  if (e.target.closest('[data-cpclose]')) closeImgqCrop();
});
el.cropGo.onclick = async () => {
  const s = cropSel;
  const im = el.cropImg;
  if (!s || !im.naturalWidth) return;
  if (imgSearchBusy) return toast('正在识别，稍等一下');
  const W = im.naturalWidth, H = im.naturalHeight;
  const x = Math.min(W - 1, Math.max(0, Math.round(s.x * W)));
  const y = Math.min(H - 1, Math.max(0, Math.round(s.y * H)));
  const w = Math.min(W - x, Math.max(1, Math.round(s.w * W)));
  const h = Math.min(H - y, Math.max(1, Math.round(s.h * H)));
  let data = '';
  try {
    data = imgqShot(im, x, y, w, h);
  } catch (e) {
    return toast('裁剪失败：' + ((e && e.message) || e), 6000);
  }
  closeImgqCrop();
  await searchByImage(data, '裁剪后的画面');
};
// 弹窗开着时 Esc 只关它自己：捕获阶段就拦下，不再往下传给播放页 / 其它快捷键
document.addEventListener('keydown', (e) => {
  if (!el.cropModal || el.cropModal.hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeImgqCrop(); }
}, true);

el.navs.forEach((b) => {
  b.onclick = () => {
    const m = b.dataset.mode;
    el.q.value = ''; el.qClear.hidden = true;
    // 播放页开着时点侧栏：先退掉播放页那条历史，落地后再跳（不留「已经关掉的播放页」，
    // 也不会和上一条历史撞出两个一样的地址）
    if (S.playing) { settleBack(() => goMode(m)); return; }
    goMode(m, {});
  };
});

/* 左上角抖音 logo：点击回首页（推荐） */
if (el.sideLogo) {
  el.sideLogo.onclick = () => {
    el.q.value = ''; el.qClear.hidden = true;
    if (S.playing) { settleBack(() => goMode('rec')); return; }
    goMode('rec', {});
  };
}

el.segs.forEach((b) => {
  b.onclick = () => {
    if (b.dataset.view === 'grid') {
      if (S.page !== 'grid') { goMode('rec'); return; }
      setSeg('grid');
      if (S.playing) closePlay();
    } else {
      setSeg('play');
      if (!S.playing) openPlay(S.idx || 0);
    }
  };
});

/* ───────────── 统计 / 抖音状态 ───────────── */
async function loadStats() {
  try {
    const d = await api('/api/stats');
    el.stTotal.textContent = d.total > 9999 ? (d.total / 1000).toFixed(1) + 'k' : d.total;
    el.stTotal.title = d.total.toLocaleString();
    el.stAuthor.textContent = d.authors > 999 ? (d.authors / 1000).toFixed(1) + 'k' : d.authors;
    el.stFav.textContent = d.fav;
  } catch (e) {}
}

/* 在线作者页登记（给油猴长按「投给」当主列表）：本地库哪个标签页正停在作者主页，后端记一份
   （/api/presence/open）。不额外开轮询：进作者页/换页/换号时立刻报一次，平时搭 dyState 每 30 秒
   的顺风车续命，关标签用 keepalive fetch 注销；后端 75 秒没续自动过期。tab id 存 sessionStorage，
   刷新不变、同浏览器多标签各自一个。 */
const PRESENCE_TAB = (() => {
  try {
    let t = sessionStorage.getItem('dylib_tab');
    if (!t) {
      t = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      sessionStorage.setItem('dylib_tab', t);
    }
    return t;
  } catch (e) { return Math.random().toString(36).slice(2, 10); }
})();
function presenceQS() {
  const a = (S.mode === 'author' && S.author) ? String(S.author) : '';
  const nick = a && S.authorInfo ? String(S.authorInfo.nickname || S.authorInfo.nick || '') : '';
  return 'tab=' + encodeURIComponent(PRESENCE_TAB) + '&author=' + encodeURIComponent(a)
    + '&nick=' + encodeURIComponent(nick);
}
function presencePing() {
  try { api('/api/dy/state?' + presenceQS()).catch(() => {}); } catch (e) {}
}
async function dyState() {
  try {
    const d = await api('/api/dy/state?' + presenceQS());
    el.dyPill.classList.toggle('ok', !!d.logged_in);
    el.dyPill.classList.toggle('warn', !!d.chrome_ok && !d.logged_in);
    el.dyPillTxt.textContent = d.logged_in ? '抖音已连接' : (d.chrome_ok ? '待登录抖音' : '连接抖音');
    el.dyPill.title = d.logged_in ? '已复用抖音登录态' : (d.note || '点一下打开抖音窗口');
  } catch (e) {
    el.dyPillTxt.textContent = '连接抖音';
  }
}
el.dyPill.onclick = () => {
  const it = curItem();
  openModal((it && it.author) || S.author || '');
};

/* ══════════════════════════════════════════════════════════
   补全资料弹窗
   ══════════════════════════════════════════════════════════ */
function openModal(author) {
  S.modalAuthor = author || '';
  const it = S.list.find((x) => x.author === S.modalAuthor) || {};
  el.mAva.src = avaURL({ author: S.modalAuthor, profile_at: it.profile_at });
  el.mName.textContent = showName(it) || S.modalAuthor || '未选择作者';
  el.mSub.textContent = it.nickname
    ? ['已核对', it.dy_id ? '抖音号 ' + it.dy_id : '',
       it.follower ? fans(it.follower) + ' 粉丝' : ''].filter(Boolean).join(' · ')
    : '本地作者名：' + (S.modalAuthor || '—');
  el.mKw.value = kwOf(S.modalAuthor) || '';
  el.mCands.innerHTML = '';
  el.mStatus.textContent = '';
  el.mStatus.className = 'm-status';
  el.modal.hidden = false;
  refreshRateTip();
  if (S.modalAuthor) setTimeout(doSearch, 60);
}

/* ───────────── 人工补全 ───────────── */
let editAuthor = '';
let editSeq = 0;

function openEdit(author) {
  editAuthor = author || '';
  if (!editAuthor) return toast('先选一个作者');
  const seq = ++editSeq;
  const fill = (p) => {
    // 弹窗还开着、还是同一个作者才回填，别盖掉用户正在敲的字
    if (!p || seq !== editSeq || el.editModal.hidden || editAuthor !== author) return;
    fillEditFields(p);
    patchToForm(localPatchGet(author));   // 轻保存过的本地改动覆盖回表单
  };
  el.eAuthor.textContent = editAuthor;
  fill(getProfileOf(editAuthor));
  if (el.eHome) {
    const p0 = getProfileOf(editAuthor) || {};
    el.eHome.value = p0.sec_uid ? homeUrlOf(p0.sec_uid) : '';
  }
  el.eErr.textContent = '';
  if (el.eRename) el.eRename.checked = false;
  el.editModal.hidden = false;
  // S.list / authorCache 里的条目可能没有 new_id（改过号的账号框会空着），
  // 作者页头部资料（/api/author/info）是权威来源，补一手回填
  if (S.mode === 'author' && S.author === author && S.authorInfo) {
    fill(S.authorInfo);
  } else {
    api('/api/author/info?author=' + encodeURIComponent(author))
      .then((d) => d && fill(d)).catch(() => {});
  }
}

function getProfileOf(author) {
  const hit = S.list.find((x) => x.author === author);
  if (hit) return hit;
  return authorCache.find((x) => x.author === author) || {};
}

/* 取「档案行」（带 dy_id / new_id 的那一份）。S.list 是**作品**，没有 new_id，
   拿它当档案会把「新抖音号」当成空串（改号判定用过一次，直接失效）。
   档案权威度：作者页 S.authorInfo（/api/author/info）> 作者列表 authorCache > 兜底。 */
function profileRow(author) {
  if (!author) return {};
  if (S.mode === 'author' && S.author === author && S.authorInfo) return S.authorInfo;
  const c = authorCache.find((x) => x.author === author);
  if (c) return c;
  return getProfileOf(author) || {};
}

/* 抖音主页链接：sec_uid 是人工肉眼能拿到、两边通用的唯一标识。
   粘一次就等于把「这个人」钉死，取资料走主页接口，不用再按抖音号搜。 */
function homeUrlOf(sec) {
  return sec ? 'https://www.douyin.com/user/' + sec : '';
}

/* 性别下拉框只有 male/female/空 三个值，库里老数据还有「男/女」中文写法，
   直接塞进 select 会匹配不上、界面显示成「未知」—— 统一在这里归一。 */
function sexSel(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'male' || s === '男') return 'male';
  if (s === 'female' || s === '女') return 'female';
  return '';
}

function fillEditFields(p) {
  if (!p) return;
  el.eNick.value = p.nickname || '';
  el.eDy.value = p.dy_id || '';
  if (el.eNewId) el.eNewId.value = p.new_id || '';
  el.eIp.value = p.ip_loc || '';
  el.eCity.value = p.city || '';
  el.eAge.value = p.age > 0 ? p.age : '';
  el.eGender.value = sexSel(p.gender);
  el.eFans.value = p.follower > 0 ? p.follower : '';
  el.eLikes.value = p.likes > 0 ? p.likes : '';
  el.eSig.value = p.signature || '';
  if (el.eNote) el.eNote.value = p.note || '';
  // 主页链接只在空着时回填，别盖掉刚粘进去的那串
  if (el.eHome && !el.eHome.value && p.sec_uid) el.eHome.value = homeUrlOf(p.sec_uid);
  // 人工查无状态跟着资料走（资料接口没带 nf 时按钮维持默认文案）
  if (el.eNf) el.eNf.textContent = p.nf ? '取消人工查无' : '人工查无';
}

/* 按主页链接抓取：不搜抖音号、不吃搜索配额。
   链接里的抖音号跟当前作者不一致时，后端先拦下来（code=dy_mismatch），
   这里弹一次确认，用户点头才把身份改成主页上那个人。
   主页 sec_uid 已挂在别的 key 名下（code=secdup）时，多半是同一账号的旧抖音号，
   确认后带 steal=True 让后端把旧号档案并入当前作者。 */
async function fillByHome(adopt, steal) {
  const url = (el.eHome ? el.eHome.value : '').trim();
  if (!url) return toast('先粘一个主页链接');
  if (!editAuthor) return toast('先选一个作者');
  el.eErr.textContent = '';
  if (el.eHomeGo) el.eHomeGo.disabled = true;
  const d = await post('/api/dy/link/fill',
    { author: editAuthor, url, adopt: !!adopt, steal: !!steal })
    .catch((e) => ({ ok: false, error: String(e) }));
  if (el.eHomeGo) el.eHomeGo.disabled = false;
  if (!d.ok) {
    if (d.code === 'dy_mismatch') {
      // 现在只有「当前作者还不是抖音号」（unknown / 昵称键）才会走到这里 ——
      // 已经是号的作者抓到不同的号，后端会直接记「新抖音号」，不改身份、不弹窗。
      const who = d.link_nick ? `「${d.link_nick}」` : '';
      if (confirm(`这个主页上的人抖音号是 ${who}「${d.link_dy}」，\n` +
                  `当前作者「${editAuthor}」还不是抖音号（或身份没归位）。\n\n` +
                  `以主页为准，把作者身份归位成「${d.link_dy}」并写入资料？`)) {
        return fillByHome(true, steal);
      }
      el.eErr.textContent = `没有归位：主页号 ${d.link_dy} ≠ 当前 ${editAuthor}`;
      return;
    }
    if (d.code === 'secdup') {
      const msg =
        `这个主页已挂在「${d.owner}」名下` +
        (d.owner_nick ? `（昵称 ${d.owner_nick}）` : '') + `。\n\n` +
        `如果那边是同一个账号的旧抖音号：点「确定」会把旧号档案整体并入当前作者\n` +
        `「${editAuthor}」——名下作品、资料、同人关联一并迁过来，再按主页写入新资料。\n\n` +
        `如果是两个不同的人：点「取消」，先去旧号那边做误判清除。`;
      if (confirm(msg)) return fillByHome(false, true);   // 先只并入旧号；改身份另走 dy_mismatch 确认
      el.eErr.textContent = `没有并入：主页仍挂在「${d.owner}」名下`;
      return;
    }
    el.eErr.textContent = d.error || '按链接抓取失败';
    return;
  }
  if (steal && d.ok) toast('旧号已并入「' + editAuthor + '」');
  if (el.eHome) el.eHome.value = homeUrlOf(d.sec);
  fillEditFields(d.profile || {});
  if (d.moved) {
    toast('已按主页号归档为「' + d.moved + '」');
    editAuthor = d.moved;
    el.eAuthor.textContent = d.moved;
    S.author = d.moved;
    // 同上：归档换号属于同一个页面，就地替换地址栏，不新增历史条目
    syncHash('replace');
  } else if (d.new_id) {
    // 主页号跟当前作者不一样，但当前作者已经是号 → 只记「新抖音号」，不动身份。
    // 两个栏各归各的：抖音号还是旧号（文件名锚点），新号进「新抖音号」栏。
    const oldId = (d.profile && d.profile.dy_id) || editAuthor;
    toast(`主页号「${d.new_id}」已记作新抖音号，旧号「${oldId}」保留`, 7000);
  } else if (d.new_id_kept) {
    // 人工已经填过另一个新号 → 抓取不覆盖人工值，只提示一声
    const mine = (d.profile && d.profile.new_id) || '';
    toast(`主页上现在是「${d.new_id_kept}」，库里已有新抖音号「${mine}」，没覆盖`, 8000);
  } else {
    toast('已按主页链接抓取：' + (d.nickname || ''));
  }
  if (S.mode === 'author' && S.author === editAuthor) {
    await loadList(true);
    S.authorInfo = null;
    await loadAuthorInfo();
    loadLinks(true);
    renderGrid();
  } else if (S.page === 'authors') {
    showAuthors(true);
  }
}

/* ───────────── 轻保存（纯本地、零请求） ─────────────
   用户明确要求：按了就保存，不管啥都不准发请求。表单值存浏览器 localStorage，
   界面立即生效；下次按「保存」时这些改动随表单一并写库，作者改名/保存成功后清掉。 */
function localPatchGet(author) {
  try {
    return (JSON.parse(localStorage.getItem('dy_local_patch') || '{}') || {})[author] || null;
  } catch (e) { return null; }
}
function localPatchSet(author, fields) {
  try {
    const all = JSON.parse(localStorage.getItem('dy_local_patch') || '{}') || {};
    all[author] = fields;
    localStorage.setItem('dy_local_patch', JSON.stringify(all));
  } catch (e) { /* localStorage 不可用（隐私模式）就算了 */ }
}
function localPatchDel(author) {
  try {
    const all = JSON.parse(localStorage.getItem('dy_local_patch') || '{}') || {};
    if (all[author]) {
      delete all[author];
      localStorage.setItem('dy_local_patch', JSON.stringify(all));
    }
  } catch (e) {}
}
// 只把 patch 里有的键覆盖进表单（不能整个 fillEditFields，会把没存的字段清空）
function patchToForm(patch) {
  if (!patch) return;
  // 号也算普通字段：轻保存存了就得回填，否则重开弹窗又变回库里的旧号
  if ('dy_id' in patch) el.eDy.value = patch.dy_id || '';
  if ('new_id' in patch && el.eNewId) el.eNewId.value = patch.new_id || '';
  if ('home_url' in patch && el.eHome) el.eHome.value = patch.home_url || '';
  if ('nickname' in patch) el.eNick.value = patch.nickname || '';
  if ('note' in patch && el.eNote) el.eNote.value = patch.note || '';
  if ('ip_loc' in patch) el.eIp.value = patch.ip_loc || '';
  if ('city' in patch) el.eCity.value = patch.city || '';
  if ('gender' in patch) el.eGender.value = sexSel(patch.gender);
  if ('signature' in patch) el.eSig.value = patch.signature || '';
  if ('age' in patch) el.eAge.value = patch.age > 0 ? patch.age : '';
  if ('follower' in patch) el.eFans.value = patch.follower > 0 ? patch.follower : '';
  if ('likes' in patch) el.eLikes.value = patch.likes > 0 ? patch.likes : '';
}
// 本地补丁合并进一行资料（不碰 _base 这种内部键）。刷新后用，保证「轻保存过的
// 号/昵称」在页面上一直是用户输入的那个，而不是库里的旧值。
function mergeLocalPatch(row) {
  if (!row || !row.author) return row;
  const p = localPatchGet(row.author);
  if (!p) return row;
  const patch = Object.assign({}, p);
  delete patch._base;
  Object.assign(row, patch);
  if ('dy_id' in patch) {
    // 作者页头部优先读 douyin / show_dy，不一起盖过去，改了号还显示旧号
    if ('douyin' in row) row.douyin = patch.dy_id;
    if ('show_dy' in row) row.show_dy = patch.dy_id;
  }
  return row;
}
// 本地资料变更统一生效路径：作者页头部、作品列表、作者列表卡片全部即时刷新
function applyLocalProfile(author, patch) {
  const p = Object.assign({}, patch || {});
  delete p._base;
  if (S.author === author && S.authorInfo) {
    Object.assign(S.authorInfo, p);
    if ('dy_id' in p) { S.authorInfo.douyin = p.dy_id; S.authorInfo.show_dy = p.dy_id; }
  }
  for (const arr of [S.list, authorCache]) {
    const row = (arr || []).find((x) => x.author === author);
    if (row) Object.assign(row, p);
  }
  renderGrid();
  for (const card of el.authorGrid.querySelectorAll('[data-author]')) {
    if (card.dataset.author !== author) continue;
    const row = authorCache.find((x) => x.author === author);
    const n = card.querySelector('.n'), m = card.querySelector('.m');
    if (n) n.textContent = p.nickname || row?.nickname || author;
    if (m) m.textContent =
      ((p.follower || row?.follower) ? fans(p.follower || row.follower) + ' 粉丝 · ' : '') +
      (row ? row.n + ' 个作品' : '') +
      ((p.dy_id || row?.dy_id) ? ' · ' + (p.dy_id || row.dy_id) : '');
  }
}

async function saveEdit(adopt) {
  const oldP = profileRow(editAuthor);
  // 轻保存过的号改动只在本地，oldP 里的号可能已经是你输入的那个了。
  // 判断「后端那边的号是啥」得看轻保存时记下的基线，否则改号会被判成没改。
  const lp = localPatchGet(editAuthor);
  const baseDy = ((lp && lp._base ? lp._base.dy_id : oldP.dy_id) || '').trim();
  const baseNew = ((lp && lp._base ? lp._base.new_id : oldP.new_id) || '').trim();
  const body = {
    author: editAuthor,
    nickname: el.eNick.value.trim(),
    dy_id: el.eDy.value.trim(),
    new_id: el.eNewId ? el.eNewId.value.trim() : '',
    home_url: el.eHome ? el.eHome.value.trim() : '',
    ip_loc: el.eIp.value.trim(),
    city: el.eCity.value.trim(),
    gender: el.eGender.value,
    signature: el.eSig.value,
    note: el.eNote ? el.eNote.value.trim() : '',
    age: Number(el.eAge.value) || 0,
    follower: Number(el.eFans.value) || 0,
    likes: Number(el.eLikes.value) || 0,
    rename: !!(el.eRename && el.eRename.checked),
  };
  if (adopt) body.adopt_link = true;
  /* 轻保存（无请求等待）：只改纯资料字段（昵称/备注/属地/性别/签名/数字），
     不碰改名、改号、new_id、主页链接 —— 这四样后端才会去抓抖音/迁库，慢的根源。
     命中就直接关弹窗、本地乐观更新，请求后台发，回来只报成败不再刷列表。 */
  const fast = !adopt && !body.rename && !body.home_url &&
    (body.dy_id || '') === baseDy &&
    (body.new_id || '') === baseNew;
  if (fast) {
    el.editModal.hidden = true;
    const patch = { nickname: body.nickname, note: body.note, ip_loc: body.ip_loc,
      city: body.city, gender: body.gender, signature: body.signature,
      age: body.age, follower: body.follower, likes: body.likes };
    applyLocalProfile(editAuthor, patch);
    post('/api/profile/edit', body)
      .then((d) => {
        if (!d.ok) {
          toast('保存失败：' + (d.error || '') + '，界面已回滚');
          if (S.author === editAuthor) {
            S.authorInfo = null;
            loadAuthorInfo().then(() => renderGrid());
          }
          if (S.page === 'authors') showAuthors(true);
        } else {
          localPatchDel(editAuthor);     // 落库了，本地补丁没用了
          toast('已保存（' + editAuthor + '）');
        }
      })
      .catch(() => toast('保存请求没发出去，检查服务是否还在'));
    return;
  }
  const origKey = editAuthor;
  const d = await post('/api/profile/edit', body).catch((e) => ({ ok: false, error: String(e) }));
  if (!d.ok && d.code === 'dy_mismatch') {
    const who = d.link_nick ? `「${d.link_nick}」` : '';
    if (confirm(`这个主页上的人抖音号是 ${who}「${d.link_dy}」，\n当前作者是「${editAuthor}」。\n\n` +
                `以主页为准，把作者身份改成「${d.link_dy}」并写入资料？`)) {
      return saveEdit(true);
    }
    el.eErr.textContent = `没有采纳：主页号 ${d.link_dy} ≠ 当前 ${editAuthor}`;
    return;
  }
  if (!d.ok) {
    el.eErr.textContent = d.error || '保存失败';
    return;
  }
  el.editModal.hidden = true;
  const rn = d.renamed;
  if (rn && rn.ok) {
    // 改过 key 了：作者页/列表都要按新 key 重新取
    localPatchDel(origKey);            // 改名后本地补丁跟旧 key 一起作废
    toast(`已归档为「${rn.author}」，${rn.moved} 个视频已合并`);
    S.author = rn.author;
    editAuthor = rn.author;
    // 号被规整了（补点/改名）：地址栏就地换成新号，别让它留成「待 push 的另一个页面」——
    // 否则下一次任何同步都会把这条历史推成新条目，而地址栏只差一个点，用户
    // 看着「页面没跳转」，后退却要多按好几下（2026-11-20 反馈）。
    syncHash('replace');
    if (S.mode === 'author') {
      await loadList(true);
      renderGrid();
      return;
    }
    if (S.page === 'authors') showAuthors(true);
    return;
  }
  if (rn && !rn.ok) toast('资料已存，但改名没成功：' + (rn.error || ''));
  else {
    localPatchDel(origKey);            // 落库了，本地补丁没用了
    toast('已保存（' + editAuthor + '）');
  }
  if (S.mode === 'author' && S.author === editAuthor) {
    await loadList(true);
    S.authorInfo = null;
    await loadAuthorInfo();
    loadLinks(true);          // 资料（昵称/号）可能变了，chips 强制刷新
    renderGrid();
  } else if (S.page === 'authors') {
    showAuthors(true);
  }
}

function closeModal() {
  el.modal.hidden = true;
}
el.modalBg.forEach((n) => (n.onclick = closeModal));
el.editBg.forEach((n) => (n.onclick = () => (el.editModal.hidden = true)));
el.eSave.onclick = () => saveEdit();
// 轻保存（2026-12-20 用户定档）：**写数据库**，只是不联动请求线上抖音接口。
// 后端 light=1：昵称/备注/抖音号/新抖音号/主页链接全部落库；改号/改名照常迁 key（本地库操作）；
// 不 dy_fill_one 搜号、不 dy_fill_link 抓主页（主页链接只把 sec_uid 记下来）。
// 以前「只存 localStorage、按保存才写库」的做法是错的 —— localStorage 只留作旧数据兜底。
el.eSaveLocal.onclick = async () => {
  if (!editAuthor) return;
  const origKey = editAuthor;
  const body = {
    author: origKey,
    nickname: el.eNick.value.trim(),
    dy_id: el.eDy.value.trim(),
    new_id: el.eNewId ? el.eNewId.value.trim() : '',
    home_url: el.eHome ? el.eHome.value.trim() : '',
    ip_loc: el.eIp.value.trim(),
    city: el.eCity.value.trim(),
    gender: el.eGender.value,
    signature: el.eSig.value,
    note: el.eNote ? el.eNote.value.trim() : '',
    age: Number(el.eAge.value) || 0,
    follower: Number(el.eFans.value) || 0,
    likes: Number(el.eLikes.value) || 0,
    rename: !!(el.eRename && el.eRename.checked),
    light: true,
  };
  const btn = el.eSaveLocal;
  if (btn.disabled) return;
  btn.disabled = true;
  let d;
  try { d = await post('/api/profile/edit', body); }
  catch (e) { d = { ok: false, error: String(e) }; }
  btn.disabled = false;
  if (!d.ok) { el.eErr.textContent = d.error || '轻保存失败'; return; }
  localPatchDel(origKey);
  el.editModal.hidden = true;
  const rn = d.renamed;
  if (rn && rn.ok) {
    const newKey = rn.author || origKey;
    localPatchDel(newKey);
    toast(rn.moved != null
      ? `已轻保存并归档为「${newKey}」，${rn.moved} 个视频已合并`
      : `已轻保存并归档为「${newKey}」`, 5000);
    S.author = newKey;
    editAuthor = newKey;
    syncHash('replace');
    if (S.mode === 'author') { await loadList(true); renderGrid(); }
    if (S.page === 'authors') showAuthors(true);
    return;
  }
  const prof = Object.assign({}, d.profile || {});
  applyLocalProfile(origKey, prof);
  toast('已轻保存（已写入数据库，未请求抖音线上接口）', 2600);
  if (S.mode === 'author' && S.author === origKey) {
    if (S.authorInfo) Object.assign(S.authorInfo, prof);
    loadLinks(true);
  }
  if (S.page === 'authors') showAuthors(true);
};
// 旧「轻保存」只存了 localStorage 没写库：启动时把遗留补丁补写进数据库，成功后清掉。
async function migrateLocalPatches() {
  let all = null;
  try { all = JSON.parse(localStorage.getItem('dy_local_patch') || '{}'); } catch (e) { all = null; }
  if (!all || typeof all !== 'object') return;
  for (const au of Object.keys(all)) {
    const p = all[au];
    if (!au || !p || typeof p !== 'object') { localPatchDel(au); continue; }
    const body = Object.assign({}, p, { author: au, light: true });
    delete body._base;
    try {
      const d = await post('/api/profile/edit', body);
      if (d && d.ok) localPatchDel(au);
    } catch (e) { /* 服务没起来，下次刷新再补 */ }
  }
}
// 「按链接抓取」：粘上主页链接直接抓，不搜抖音号
if (el.eHomeGo) el.eHomeGo.onclick = () => fillByHome(false);
// 人工补全弹窗里的「＋ 加关联账号」：给当前作者挂一个同人异号（全局绑，作者列表页也能用）
if (el.eLink) el.eLink.onclick = () => openLinkAdd();

/* 误判清除：自动补全抓错了人（比如被同名/同搜索词的别的账号顶掉），
   把资料整行删掉回到「未知 · 归档」；作品、文件、人工改名过的 key 都不动 */
el.eClear.onclick = async () => {
  if (!editAuthor) return;
  const p = getProfileOf(editAuthor) || {};
  const who = p.nickname ? `「${editAuthor}」（当前资料：${p.nickname}）` : `「${editAuthor}」`;
  if (!confirm(`确定清除 ${who} 的自动补全资料？\n资料会删掉、回到「未知 · 归档」，作品和文件不受影响。`)) return;
  const d = await post('/api/dy/author/clear', { author: editAuthor })
    .catch((e) => ({ ok: false, error: String(e) }));
  if (!d.ok) { el.eErr.textContent = d.error || '清除失败'; return; }
  el.editModal.hidden = true;
  toast(d.removed ? `已清除「${editAuthor}」的资料（${d.removed} 条）` : `「${editAuthor}」本来就没有资料`);
  if (S.mode === 'author' && S.author === editAuthor) {
    await loadList(true);
    S.authorInfo = null;
    await loadAuthorInfo();
    loadLinks(true);
    renderGrid();
  } else if (S.page === 'authors') {
    showAuthors(true);
  }
};

/* 人工查无：人工确认过这个号在抖音上查不到 —— 打标记后批量补全/补缺字段/
   待细查/待补计数全部跳过它；再点一次取消。 */
el.eNf.onclick = async () => {
  if (!editAuthor) return;
  const p = getProfileOf(editAuthor) || {};
  const cur = !!p.nf;
  if (!cur) {
    const who = p.nickname ? `「${p.nickname}」（${editAuthor}）` : `「${editAuthor}」`;
    if (!confirm(`把 ${who} 标记为「人工查无」？\n` +
        '标记后：批量补全、补缺字段、待细查都不再带上这个号，\n' +
        '作者卡片挂「人工查无」徽章；再点一次按钮可取消。')) return;
  }
  const d = await post('/api/profile/edit', { author: editAuthor, nf: cur ? 0 : 1 })
    .catch((e) => ({ ok: false, error: String(e) }));
  if (!d.ok) { el.eErr.textContent = d.error || '操作失败'; return; }
  el.eNf.textContent = cur ? '人工查无' : '取消人工查无';
  toast(cur ? `已取消「${editAuthor}」的人工查无` : `已标记「${editAuthor}」为人工查无`);
  // authorCache / S.list 里的 nf 同步更新，免得徽章要等下次刷新才变
  const srcs = [getProfileOf(editAuthor), S.authorInfo];
  srcs.forEach((o) => { if (o && 'nf' in (o || {})) o.nf = !cur; });
  authorCache.forEach((a) => { if (a.author === editAuthor) a.nf = !cur; });
  if (S.mode === 'author' && S.author === editAuthor) {
    renderGrid();
  } else if (S.page === 'authors') {
    showAuthors(true);
  }
};

async function refreshRateTip() {
  try {
    const d = await api('/api/dy/state');
    const r = d.rate || {};
    const parts = [];
    if (!d.chrome_ok) parts.push('还没打开抖音窗口');
    else if (!d.logged_in) parts.push('窗口已开但未登录，先登录一次');
    else parts.push('已连接');
    if (r.last_minute != null) parts.push(`本分钟 ${r.last_minute}/${r.limit_minute} · 本小时 ${r.last_hour}/${r.limit_hour}`);
    parts.push('每次之间随机停顿，按真人节奏来');
    el.mRate.textContent = parts.join(' · ');
  } catch (e) {}
}

async function doSearch() {
  const kw = el.mKw.value.trim();
  if (!kw) { el.mKw.focus(); return; }
  el.mSearch.disabled = true;
  el.mSearch.textContent = '搜索中';
  el.mStatus.className = 'm-status';
  el.mStatus.textContent = '正在打开抖音搜索…（首次会慢一点）';
  el.mCands.innerHTML = '';
  try {
    const d = await post('/api/dy/search', { author: S.modalAuthor, kw });
    if (d.need_verify) {
      el.mStatus.className = 'm-status err';
      el.mStatus.textContent = '抖音弹了验证码，请在抖音窗口里滑一下，然后点「搜索」重试。';
      return;
    }
    if (!d.ok) {
      el.mStatus.className = 'm-status err';
      el.mStatus.textContent = d.error || '搜索失败';
      return;
    }
    const items = d.items || [];
    if (!items.length) {
      el.mStatus.className = 'm-status';
      el.mStatus.textContent = '没搜到用户。换个关键词试试，比如昵称或抖音号。';
      return;
    }
    el.mStatus.className = 'm-status ok';
    el.mStatus.textContent = `用「${d.kw}」搜到 ${items.length} 个，选一个就是你的人了`;
    el.mCands.innerHTML = items.map((x, i) => `
      <div class="cand" data-i="${i}">
        <img class="ava" src="${x.avatar || '/avatar/?.svg'}" alt="" onerror="this.src='/avatar/?.svg'" />
        <div class="c-info">
          <div class="c-n">${esc(x.nickname || '—')}${x.dy_id ? `<em>${esc(x.dy_id)}</em>` : ''}</div>
          <div class="c-m">${x.follower ? fans(x.follower) + ' 粉丝' : '粉丝数未知'}${x.likes ? ' · ' + fans(x.likes) + ' 获赞' : ''}${x.signature ? ' · ' + esc(x.signature) : ''}</div>
        </div>
        <button class="use" data-use="${i}">用它</button>
      </div>`).join('');
    el.mCands._items = items;
  } catch (e) {
    el.mStatus.className = 'm-status err';
    el.mStatus.textContent = '搜索出错：' + e.message;
  } finally {
    el.mSearch.disabled = false;
    el.mSearch.textContent = '搜索';
    refreshRateTip();
  }
}

el.mSearch.onclick = doSearch;
el.mKw.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

el.mCands.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-use]');
  if (!btn) return;
  const items = el.mCands._items || [];
  const cand = items[Number(btn.dataset.use)];
  if (!cand) return;
  btn.disabled = true;
  btn.textContent = '写入中';
  try {
    const d = await post('/api/dy/apply', { author: S.modalAuthor, cand });
    if (d.ok) {
      const p = d.profile || {};
      // 先就地更新，界面立刻能看见
      S.list.forEach((x) => {
        if (x.author === S.modalAuthor) {
          Object.assign(x, {
            nickname: p.nickname || x.nickname,
            dy_id: p.dy_id || x.dy_id,
            follower: p.follower || x.follower,
            signature: p.signature || x.signature,
            avatar_file: p.avatar_file || x.avatar_file,
            profile_at: p.updated_at || Date.now() / 1000,
          });
        }
      });
      el.mStatus.className = 'm-status ok';
      el.mStatus.textContent = '资料已写入' + (d.enriching ? '，正在读取 TA 的主页…' : '');
      if (S.mode === 'author') renderGrid();
      else if (S.playing) showFeed(playIdx());
      else renderGrid();
      loadStats();
      if (d.enriching) pollEnrich(S.modalAuthor, 0);
      else setTimeout(closeModal, 700);
    } else {
      el.mStatus.className = 'm-status err';
      el.mStatus.textContent = d.error || '写入失败';
    }
  } catch (err) {
    el.mStatus.className = 'm-status err';
    el.mStatus.textContent = '写入失败：' + err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '用它';
  }
});

/* 等后台把主页那一排资料读完（关注/获赞/简介/IP/年龄/地区） */
async function pollEnrich(author, n) {
  if (n > 14) { closeModal(); return; }
  const p = await api('/api/profile?author=' + encodeURIComponent(author)).catch(() => ({}));
  if (p && p.enrich === 'done') {
    S.list.forEach((x) => {
      if (x.author !== author) return;
      Object.assign(x, {
        nickname: p.nickname || x.nickname,
        dy_id: p.dy_id || x.dy_id,
        follower: p.follower || x.follower,
        following: p.following || x.following,
        likes: p.likes || x.likes,
        works: p.works || x.works,
        signature: p.signature || x.signature,
        ip_loc: p.ip_loc || x.ip_loc,
        age: p.age || x.age,
        gender: p.gender || x.gender,
        city: p.city || x.city,
        avatar_file: p.avatar_file || x.avatar_file,
        profile_at: p.updated_at || x.profile_at,
      });
    });
    el.mStatus.textContent = '资料已补全 ✓';
    if (S.mode === 'author') renderGrid();
    else if (S.playing) showFeed(playIdx());
    else renderGrid();
    setTimeout(closeModal, 900);
    return;
  }
  if (p && String(p.enrich || '').startsWith('error')) {
    el.mStatus.className = 'm-status err';
    el.mStatus.textContent = '主页读取失败（可能是验证码或超时），基础资料已保存。';
    setTimeout(closeModal, 1400);
    return;
  }
  setTimeout(() => pollEnrich(author, n + 1), 2200);
}

el.mOpenDy.onclick = async () => {
  el.mStatus.className = 'm-status';
  el.mStatus.textContent = '正在打开抖音窗口…';
  const d = await post('/api/dy/open').catch(() => ({}));
  if (d.ok) {
    el.mStatus.className = 'm-status ok';
    el.mStatus.textContent = d.started
      ? '窗口已打开。如果没登录，请在窗口里扫码登录一次，之后会一直记住。'
      : '窗口已经在跑了，直接用。';
    setTimeout(refreshRateTip, 1500);
  } else {
    el.mStatus.className = 'm-status err';
    el.mStatus.textContent = d.error || '打不开浏览器';
  }
};

/* ───────────── 重新识别文件名（补作者 / 抖音号） ───────────── */
el.btnReparse.onclick = async () => {
  if (!confirm('按文件名把作者、抖音号、作品号重新识别一遍？\n\n· 空作者会补上（大部分「未知作者」都在这一步归位）\n· 抖音号会按目录内同一作者互填\n· 人工归档过的作者不会被覆盖\n\n约 30 秒。开始吗？')) return;
  const d = await post('/api/reparse', { only_empty: false }).catch(() => ({}));
  if (!d.ok) return toast((d && d.error) || '启动失败');
  el.btnReparse.disabled = true;
  el.btnReparse.textContent = '识别中…';
  const tick = async () => {
    const st = await api('/api/reparse').catch(() => null);
    if (st && st.running) {
      el.btnReparse.textContent = `识别中 ${st.done}/${st.total || '?'}`;
      setTimeout(tick, 900);
      return;
    }
    el.btnReparse.disabled = false;
    el.btnReparse.textContent = '重新识别';
    if (st && st.error) return toast('识别失败：' + st.error);
    toast(`识别完成：补上 ${st.added || 0} 条；共 ${st.changed || 0} 条更新`);
    showAuthors(true);
    loadStats();
  };
  tick();
};

/* ───────────── 补全接口通道 / 间隔（用户可调，localStorage 记住） ─────────────
   游客接口：纯 HTTP 打 search/sug，不占搜索配额、不受搜索冻结影响 → 可以放心批量。
   登录接口：带浏览器登录 cookie 的老方案，作为备用（配额紧、容易撞 2484）。
   间隔：作者之间等几秒。留空＝各通道默认节奏（游客 1~1.4s / 搜索 20s）。 */
const FILL_OPT_KEY = 'dy_fill_opt';
function fillOpt() {
  const channel = el.fillChannel && el.fillChannel.value === 'login' ? 'login' : 'visitor';
  let gap = 0;
  const raw = ((el.fillGap && el.fillGap.value) || '').trim();
  if (raw) {
    const v = Number(raw);
    if (isFinite(v) && v > 0) gap = Math.min(300, Math.max(0.2, v));
  }
  return { channel, gap };
}
function fillOptText() {
  const o = fillOpt();
  return (o.channel === 'login' ? '登录接口' : '游客接口') +
    (o.gap ? ` · 间隔 ${o.gap}s` : ' · 默认间隔');
}
function saveFillOpt() {
  try { localStorage.setItem(FILL_OPT_KEY, JSON.stringify(fillOpt())); } catch (e) {}
}
(function initFillOpt() {
  let o = {};
  try { o = JSON.parse(localStorage.getItem(FILL_OPT_KEY) || '{}') || {}; } catch (e) {}
  if (el.fillChannel) el.fillChannel.value = o.channel === 'login' ? 'login' : 'visitor';
  if (el.fillGap) el.fillGap.value = o.gap ? o.gap : '';
  if (el.fillChannel) el.fillChannel.onchange = () => {
    saveFillOpt();
    toast(el.fillChannel.value === 'login'
      ? '已切到登录接口（备用方案，会吃搜索配额）'
      : '已切到游客接口（不占搜索配额，可放心批量）');
  };
  if (el.fillGap) {
    el.fillGap.onchange = saveFillOpt;
    el.fillGap.onblur = saveFillOpt;
  }
})();

/* ───────────── 待细查（游客接口没查到 → 登录接口复核） ─────────────
   游客通道只打联想接口（search/sug），英文短号、下划线号、刚改过号的作者经常搜不出来。
   这类不判「待人工」，单独记成 review，等用户挑个时间用登录接口单独复核。 */
let reviewCache = [];
async function loadReview() {
  const d = await api('/api/dy/review').catch(() => ({}));
  reviewCache = d.items || [];
  const n = d.total != null ? d.total : reviewCache.length;
  if (el.btnReview) {
    el.btnReview.hidden = n === 0;
    el.btnReview.textContent = '待细查（' + n + '）';
  }
  if (el.reviewCount) el.reviewCount.textContent = n;
  if (el.reviewGapHint) {
    const o = fillOpt();
    el.reviewGapHint.textContent = o.gap ? `间隔 ${o.gap}s` : '默认间隔';
  }
  if (el.reviewList) {
    el.reviewList.innerHTML = reviewCache.length
      ? reviewCache.map((x) => `
        <div class="rv-item" data-author="${esc(x.author)}">
          <span class="n" title="${esc(x.author)}">${esc(x.nickname || x.author)}</span>
          <span class="k">${x.n || 0} 个</span>
          <span class="r" title="${esc(x.reason)}">${esc(x.reason)}</span>
          <button class="one" data-rvone="${esc(x.author)}">登录复核</button>
        </div>`).join('')
      : '<div class="rv-empty">没有待细查的作者</div>';
  }
  return n;
}
function closeReview() { if (el.reviewModal) el.reviewModal.hidden = true; }
async function runReview(opt) {
  if (S.batchId) return toast('已有任务在跑，先等它结束');
  const body = { channel: opt.login ? 'login' : 'visitor', gap: fillOpt().gap };
  if (opt.authors && opt.authors.length) body.authors = opt.authors;
  const d = await post('/api/dy/review/run', body).catch(() => ({}));
  if (!d.ok) {
    // 登录通道撞上搜索冻结：如实提示，绝不自动重试（惩罚期反复请求只会续期）
    if (d.frozen) { el.btnProbe.hidden = false; el.btnProbe.classList.add('probe-on'); }
    return toast(d.error || '启动失败');
  }
  closeReview();
  S.batchId = d.id;
  el.batchBar.hidden = false;
  el.bbFill.classList.remove('bb-blocked');
  el.bbFill.style.width = '0%';
  el.bbTxt.textContent = `${opt.login ? '登录' : '游客'}接口复核 0/${d.count || 0}`;
  pollBatch(d.count || 0);
}
el.btnReview.onclick = () => { loadReview(); el.reviewModal.hidden = false; };
el.reviewModal.onclick = (e) => {
  if (e.target.closest('[data-rclose]')) return closeReview();
  const one = e.target.closest('[data-rvone]');
  if (one) return runReview({ authors: [one.dataset.rvone], login: true });
};
el.reviewRunLogin.onclick = () => runReview({ login: true });
el.reviewRunVisitor.onclick = () => runReview({ login: false });
el.reviewClear.onclick = async () => {
  if (!reviewCache.length) return toast('列表是空的');
  if (!confirm(`把这 ${reviewCache.length} 位从「待细查」里划掉？\n（只清标记，不动作品和资料）`)) return;
  const d = await post('/api/dy/review/clear',
    { authors: reviewCache.map((x) => x.author) }).catch(() => ({}));
  if (!d.ok) return toast(d.error || '清理失败');
  toast(`已划掉 ${d.cleared} 位`);
  await loadReview();
  showAuthors(true);
};

/* ───────────── 批量补全 ───────────── */
el.btnFetchMissing.onclick = async () => {
  const t = await api('/api/dy/targets').catch(() => ({}));
  const n = t.total || 0;
  if (!n) return toast('全部作者都补全过了');
  if (!confirm(`要补全 ${n} 位作者（${fillOptText()}）。开始吗？`)) return;
  const d = await post('/api/dy/batch', { ...fillOpt() }).catch(() => ({}));
  if (!d.ok) {
    // 已有任务在跑：不报错，直接接管那个任务的进度条继续看
    if (d.running && d.id) {
      S.batchId = d.id;
      el.batchBar.hidden = false;
      barNormal();
      toast('已有批量任务在跑，已接管进度');
      return pollBatch(d.count || 0);
    }
    return toast(d.error || '启动失败');
  }
  S.batchId = d.id;
  el.batchBar.hidden = false;
  barNormal();
  el.bbFill.style.width = '0%';
  el.bbTxt.textContent = `批量补全 0/${d.count || n}`;
  pollBatch(d.count || n);
};

/* 补全缺字段：资料不全 + 可重试的「待人工」，有 sec_uid 的打接口，没有的退回搜索 */
el.btnRepair.onclick = async () => {
  const t = await api('/api/dy/targets?mode=incomplete&retry=1').catch(() => ({}));
  const n = t.total || 0;
  if (!n) return toast('没有资料不全的作者');
  if (!confirm('有 ' + n + ' 位作者的资料不全或缺字段（含「待人工」可重试的），' +
    fillOptText() + '。开始吗？')) return;
  const d = await post('/api/dy/batch',
    { mode: 'incomplete', retry: true, ...fillOpt() }).catch(() => ({}));
  if (!d.ok) {
    if (d.running && d.id) {
      S.batchId = d.id;
      el.batchBar.hidden = false;
      barNormal();
      toast('已有批量任务在跑，已接管进度');
      return pollBatch(d.count || 0);
    }
    return toast(d.error || '启动失败');
  }
  S.batchId = d.id;
  el.batchBar.hidden = false;
  barNormal();
  el.bbFill.style.width = '0%';
  el.bbTxt.textContent = `补齐资料 0/${d.count || n}`;
  pollBatch(d.count || n);
};

el.btnBatchStop.onclick = async () => {
  if (!S.batchId) return;
  await post('/api/dy/stop', { id: S.batchId }).catch(() => {});
  clearTimeout(S.batchTimer);
  el.batchBar.hidden = true;
  S.batchId = '';
  toast('已停止');
};

/* 手动「探一次」：整个系统里**只有这里**会在冻结期碰搜索接口，
   而且一次只发 1 个请求 —— 后台任何循环都不许自己回来重试 */
el.btnProbe.onclick = async () => {
  if (!confirm('会向抖音发 1 次搜索请求，确认是否解封。\n\n⚠ 还在惩罚期的话，这一次请求会让罚期从头计时。\n不是特别急着补全，建议直接等冻结结束。继续？')) return;
  el.btnProbe.disabled = true;
  el.btnProbe.textContent = '探测中…';
  const d = await post('/api/dy/freeze', { op: 'probe', force: true }).catch(() => ({}));
  el.btnProbe.disabled = false;
  el.btnProbe.textContent = '探一次';
  if (d.ok) {
    el.bbFill.classList.remove('bb-blocked');
    el.bbTxt.textContent = d.msg || '搜索已恢复';
    el.btnProbe.hidden = true;
    el.btnProbe.classList.remove('probe-on');
    toast('搜索通了，可以重新开跑');
    return;
  }
  el.bbTxt.textContent = `还是不通 · 已重新冻结 ${d.left_text || ''}` +
    (d.error ? `（${String(d.error).slice(0, 40)}）` : '');
  toast('还是不通，已重新冻结');
};

function pollBatch(total) {
  clearTimeout(S.batchTimer);
  S.batchTimer = setTimeout(async () => {
    try {
      const d = await api('/api/dy/task?id=' + S.batchId);
      if (!d || d.state === 'none') return;
      const pct = d.total ? (d.done / d.total) * 100 : 0;
      el.bbFill.style.width = pct + '%';
      el.bbTxt.textContent = `批量补全 ${d.done}/${d.total} · 成功 ${d.ok} · 失败 ${d.fail}` +
        (d.channel ? ` · ${d.channel === 'login' ? '登录接口' : '游客接口'}` : '') +
        (d.current ? ' · 当前 ' + d.current : '');
      if (d.state === 'running') pollBatch(total);
      else if (d.state === 'blocked') {
        // 撞到风控：任务当场停了，进度条留着显示原因，不再自动重试
        el.bbFill.style.width = '100%';
        el.bbFill.classList.add('bb-blocked');
        const fz = await api('/api/dy/freeze').catch(() => null);
        el.bbTxt.textContent = `已停手（${d.done}/${d.total}）· ` +
          (fz && fz.frozen ? `搜索冻结 ${fz.left_text}` : '抖音限流') +
          ' · 期间不发任何请求';
        el.btnProbe.hidden = false;
        el.btnProbe.classList.add('probe-on');
        S.batchId = '';
        toast('撞到抖音限流，批量已自动停止（不再反复请求）');
      } else {
        el.batchBar.hidden = true;
        S.batchId = '';
        const rv = await api('/api/dy/review').catch(() => ({}));
        const rn = rv.total || 0;
        showAuthors(true);
        toast(`批量完成：成功 ${d.ok}，失败 ${d.fail}` + (rn ? ` · 待细查 ${rn} 位` : ''));
      }
    } catch (e) {
      pollBatch(total);
    }
  }, 3000);
}

/* ───────────── 启动 ───────────── */
window.addEventListener('beforeunload', () => { if (S.playing) flushProgress(true); });

/* 从地址栏恢复某一个视频（刷新/前进后退时停在正在看的那条） */
async function openById(id) {
  if (!id) return;
  // 抖音线上作品的前进/后退恢复：从内存里的作品列表找回（id 形如 dy_<aweme_id>）
  if (String(id).startsWith('dy_')) {
    const st = S.dyw;
    const i = st ? (st.items || []).findIndex((x) => 'dy_' + x.id === id) : -1;
    if (i >= 0) return openDyPlay(i);
    return toast('这条是抖音线上作品，回作者页重新打开吧');
  }
  const d = await api('/api/items?id=' + encodeURIComponent(id) + '&limit=1').catch(() => ({}));
  const it = (d.items || [])[0];
  if (!it) return toast('这条视频不在了');
  let i = S.list.findIndex((x) => x.id === it.id);
  if (i < 0) {
    S.list.unshift(it);
    i = 0;
    S.total = Math.max(S.total, S.list.length);
    renderGrid();
  }
  openPlay(i);
}

/* 背景图跟着页面滚动 / 窗口缩放重新摆位 */
[el.viewGrid, el.viewAuthors].forEach((n) => {
  if (n) n.addEventListener('scroll', queueAhBg, { passive: true });
});
// 右下角首尾跳转：滚到顶/底时把对应半段压暗（很轻，不节流也不卡）
if (el.viewGrid) el.viewGrid.addEventListener('scroll', syncJump, { passive: true });
window.addEventListener('resize', () => {
  queueAhBg();
  syncJump();
});

/* 滚动时把位置记进页面缓存（节流 150ms）：这样进播放页/切页前，
   缓存里已经是最新的位置，回退才能落回原处 */
let scrollSaveAt = 0;
if (el.viewGrid) {
  el.viewGrid.addEventListener('scroll', () => {
    const now = Date.now();
    if (now - scrollSaveAt < 150) return;
    scrollSaveAt = now;
    savePageState();
  }, { passive: true });
}
if (el.viewAuthors) {
  el.viewAuthors.addEventListener('scroll', () => {
    const now = Date.now();
    if (now - scrollSaveAt < 150) return;
    scrollSaveAt = now;
    saveAuthorsState();
  }, { passive: true });
}

/* 滚动容器是 .page 自己，浏览器那套 window 滚动恢复帮不上忙，统一关掉手动接管 */
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

/* 刷新页面后找回还在跑的批量任务：后端任务不随页面刷新停，
   问一次 /api/dy/task（不带 id 就是在跑的那个），有就把进度条接回来 */
async function reattachBatch() {
  try {
    const d = await api('/api/dy/task');
    if (d && d.state === 'running' && d.id) {
      S.batchId = d.id;
      el.batchBar.hidden = false;
      barNormal();
      el.bbTxt.textContent = `批量补全 ${d.done}/${d.total} · 成功 ${d.ok} · 失败 ${d.fail}`;
      return pollBatch(d.total || 0);
    }
    if (d && d.scheduled) {
      // 睡觉前挂的「定时开跑」还没到点：进度条位置先显示倒计时
      el.batchBar.hidden = false;
      el.bbFill.style.width = '0%';
      el.bbTxt.textContent = `批量补全已排定 ${d.scheduled.clock} 开跑（还有 ${d.scheduled.left_text}）`;
      pollSched();
      return;
    }
    // 搜索端点被风控冻结时，一进来就把状态摆出来（免得以为「点了没反应」）
    const fz = await api('/api/dy/freeze').catch(() => null);
    if (fz && fz.frozen) showFrozen(fz);
  } catch (e) { /* 服务没起就算了 */ }
}

/* 进度条回到「正常跑」状态：把冻结态的告警色和「探一次」收掉 */
function barNormal() {
  el.btnBatchStop.hidden = false;
  el.btnProbe.hidden = true;
  el.btnProbe.classList.remove('probe-on');
  el.bbFill.classList.remove('bb-blocked');
}

/* 冻结状态条：把「还剩多久 / 为什么 / 怎么手动探」摆清楚 */
function showFrozen(fz) {
  el.batchBar.hidden = false;
  el.bbFill.style.width = '100%';
  el.bbFill.classList.add('bb-blocked');
  el.bbTxt.textContent = `抖音限流，已停手 · 搜索冻结中，剩 ${fz.left_text}` +
    (fz.reason ? `（${fz.reason}）` : '') + ' · 期间不发任何请求';
  el.btnProbe.hidden = false;
  el.btnProbe.classList.add('probe-on');
  el.btnBatchStop.hidden = true;      // 冻结时本来就没任务在跑，别摆个「停止」
}

/* 等定时任务到点：每分钟问一次，开跑后自动切成正常进度条 */
function pollSched() {
  clearTimeout(S.schedTimer);
  S.schedTimer = setTimeout(async () => {
    try {
      const d = await api('/api/dy/task');
      if (d && d.state === 'running' && d.id) {
        S.batchId = d.id;
        el.batchBar.hidden = false;
        el.bbTxt.textContent = `批量补全 ${d.done}/${d.total} · 成功 ${d.ok} · 失败 ${d.fail}`;
        return pollBatch(d.total || 0);
      }
      if (d && d.scheduled) {
        el.bbTxt.textContent = `批量补全已排定 ${d.scheduled.clock} 开跑（还有 ${d.scheduled.left_text}）`;
        return pollSched();
      }
      el.batchBar.hidden = true;
    } catch (e) { pollSched(); }
  }, 60000);
}

/* ══════════════════════════════════════════════════════════
   列表卡片悬浮播放（模仿抖音）：鼠标停在封面上一会儿，封面变成特殊播放框自动播，
   里面带 暂停 / 进度条（点/拖） / 取消静音。只对本地视频生效（图文 / 线上 dy_ 不算）。
   ══════════════════════════════════════════════════════════ */
const HV = { card: null, it: null, timer: 0, hide: 0, box: null, v: null, elV: null,
             albumWrap: null, albumApi: null, fill: null, time: null, play: null, mute: null, dragging: false };
let hvCurId = '';

function hvVol() { return Math.min(1, Math.max(0.2, Number(S.volume) || 0.7)); }

// 悬浮预览里点「播放 / 喇叭」开声（或静音）后记住，全站通用（服务端 /api/dlcfg 的 hover_sound）
function hvRememberSound(on) {
  S.hoverSound = !!on;
  if (el.cfgHoverSound) el.cfgHoverSound.checked = !!on;
  post('/api/dlcfg', { hover_sound: !!on }).catch(() => {});
}

function hvSyncMute() {
  if (!HV.mute || !HV.v) return;
  const m = HV.v.muted;
  HV.mute.querySelector('use').setAttribute('href', m ? '#i-voloff' : '#i-vol');
  HV.mute.title = m ? '取消静音' : '静音';
  HV.mute.classList.toggle('off', m);
}

function hvMediaIcon(btn, href) { if (btn) btn.querySelector('use').setAttribute('href', href); }

// 给播放器对象（<video> 或图文轮播器）挂控制条同步：只认「当前正在播的这个」，切走后的旧事件一律忽略
function hvBindMedia(v, isAlbum) {
  const live = () => HV.v === v;
  v.addEventListener('play', () => { if (live()) hvMediaIcon(HV.play, '#i-pause'); });
  v.addEventListener('pause', () => { if (live()) hvMediaIcon(HV.play, '#i-play'); });
  const paint = () => {
    if (!live()) return;
    if (v.duration && isFinite(v.duration)) {
      HV.fill.style.width = Math.min(100, (v.currentTime / v.duration) * 100) + '%';
      HV.time.textContent = clock(v.currentTime) + ' / ' + clock(v.duration);
    }
  };
  v.addEventListener('timeupdate', paint);
  v.addEventListener('loadedmetadata', paint);
  if (!isAlbum) v.addEventListener('error', () => { if (live()) hvHide(); });
}

function hvEnsure() {
  if (HV.box && HV.box.isConnected) return HV.box;
  const box = document.createElement('div');
  box.className = 'hvbox';
  box.hidden = true;
  box.innerHTML =
    '<video class="hvv" playsinline loop preload="auto"></video>' +
    '<div class="hvalbum" hidden></div>' +
    '<div class="hvbar">' +
      '<button type="button" class="hvbtn hv-play" title="播放 / 暂停"><svg class="i"><use href="#i-pause"/></svg></button>' +
      '<span class="hvtime">0:00 / 0:00</span>' +
      '<div class="hvtrack"><i class="hvfill"></i></div>' +
      '<button type="button" class="hvbtn hv-mute" title="取消静音"><svg class="i"><use href="#i-voloff"/></svg></button>' +
    '</div>';
  const v = box.querySelector('video.hvv');
  const albumWrap = box.querySelector('.hvalbum');
  const fill = box.querySelector('.hvfill');
  const time = box.querySelector('.hvtime');
  const playBtn = box.querySelector('.hv-play');
  const muteBtn = box.querySelector('.hv-mute');
  const track = box.querySelector('.hvtrack');
  HV.box = box; HV.elV = v; HV.v = v; HV.albumWrap = albumWrap;
  HV.fill = fill; HV.time = time; HV.play = playBtn; HV.mute = muteBtn;
  // 播放器里的按下绝不能冒泡到卡片：不然点暂停会变成「进播放页」，或者起手拖卡片
  ['mousedown', 'pointerdown', 'dblclick'].forEach((ev) =>
    box.addEventListener(ev, (e) => {
      e.stopPropagation();
      if (ev === 'mousedown' || ev === 'pointerdown') e.preventDefault();
    }));
  // 点控制条以外的地方（画面本体）= 打开播放页（跟直接点卡片一样）
  box.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target.closest('.hvbar')) return;
    const c = HV.card;
    if (c && c.isConnected) c.click();
  });
  playBtn.onclick = () => {
    const p = HV.v;
    if (!p) return;
    if (p.paused) {
      if (p.muted) {
        // 点击播放即出声，并记住这个选择
        p.muted = false;
        p.volume = hvVol();
        hvRememberSound(true);
        hvSyncMute();
      }
      p.play().catch(() => {});
    } else {
      p.pause();
    }
  };
  muteBtn.onclick = () => {
    const p = HV.v;
    if (!p) return;
    if (p.muted) {
      p.muted = false;
      p.volume = hvVol();
      if (p.paused) p.play().catch(() => {});
      hvRememberSound(true);
    } else {
      p.muted = true;
      hvRememberSound(false);
    }
    hvSyncMute();
  };
  const seek = (e) => {
    const p = HV.v;
    const dur = (p && p.duration && isFinite(p.duration)) ? p.duration : 0;
    if (!dur) return;
    const r = track.getBoundingClientRect();
    const k = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    const tt = k * dur;
    if (HV.scrub) HV.scrub.seeker.seek(tt);
    fill.style.width = (k * 100) + '%';
    time.textContent = clock(tt) + ' / ' + clock(dur);
  };
  track.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    HV.dragging = true;
    hovThumbHide();
    try { track.setPointerCapture(e.pointerId); } catch (err) {}
    if (!HV.scrub) {
      const p = HV.v;
      const was = !!(p && !p.paused);
      if (was) { try { p.pause(); } catch (err) {} }
      HV.scrub = { was, seeker: coalescedSeeker(p, (p && p.duration) || 0) };
    }
    seek(e);
  });
  track.addEventListener('pointermove', (e) => { if (HV.dragging) seek(e); });
  const endDrag = () => {
    if (!HV.dragging && !HV.scrub) return;
    HV.dragging = false;
    const s = HV.scrub;
    HV.scrub = null;
    if (!s) return;
    s.seeker.finish();
    const p = HV.v;
    if (s.was && p) { try { const pr = p.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (err) {} }
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);
  track.addEventListener('lostpointercapture', endDrag);
  // 进度条悬浮小图（视频抽帧 / 图文素材原图）
  bindBarHover(track, (p) => {
    const v = HV.v, it = HV.it;
    if (!v || !it) return null;
    if (v.album && v._al) return albumHoverInfo(v._al, p);
    const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
    if (!dur) return null;
    const src = v.currentSrc || v.src || '';
    if (!src) return null;
    const tt = p * dur;
    return { kind: 'video', src, t: tt, label: clock(tt) };
  }, () => !!HV.dragging);
  hvBindMedia(v, false);
  box.addEventListener('mouseenter', () => { clearTimeout(HV.hide); });
  box.addEventListener('mouseleave', hvHideSoon);
  return box;
}

function hvEligible(card) {
  if (!card || !card.classList || !card.classList.contains('card')) return null;
  if (card.classList.contains('dy')) return null;
  if (S.hoverPlay === false) return null;
  if (S.playing || S.page !== 'grid' || S.mode === 'wall') return null;
  if (S.pick) return null;
  const id = card.dataset ? (card.dataset.id || '') : '';
  if (!id || id.startsWith('dy_')) return null;
  const it = (S.list || []).find((x) => String(x.id) === String(id));
  if (!it || it._ext || it._dy || it._album) return null;
  return it;
}

function hvHide() {
  clearTimeout(HV.timer); clearTimeout(HV.hide);
  if (HV.card) HV.card.classList.remove('hv-on');
  HV.card = null; HV.it = null; hvCurId = '';
  HV.dragging = false;
  if (HV.scrub) { try { HV.scrub.seeker.finish(); } catch (e) {} HV.scrub = null; }
  if (HV.box) HV.box.hidden = true;
  if (HV.albumApi) {
    try { HV.albumApi.destroy(); } catch (e) {}
    HV.albumApi = null;
  }
  if (HV.albumWrap) { HV.albumWrap.hidden = true; HV.albumWrap.innerHTML = ''; }
  if (HV.elV) {
    HV.elV.hidden = true;
    try { HV.elV.pause(); } catch (e) {}
    try { HV.elV.removeAttribute('src'); HV.elV.load(); } catch (e) {}
  }
  HV.v = null;
}

function hvHideSoon() {
  clearTimeout(HV.hide);
  HV.hide = setTimeout(() => {
    if (!HV.card) return;
    const c = HV.card;
    if (c.matches(':hover') || (HV.box && !HV.box.hidden && HV.box.matches(':hover'))) return;
    hvHide();
  }, 110);
}

function hvShow(card, it) {
  if (!card.isConnected || !hvEligible(card)) return;
  const cover = card.querySelector('.cover');
  if (!cover) return;
  if (HV.card === card && HV.box && !HV.box.hidden) return;
  hvHide();
  const box = hvEnsure();
  cover.appendChild(box);
  HV.card = card; HV.it = it; hvCurId = String(it.id);
  box.style.width = '';
  box.style.height = '';
  HV.fill.style.width = '0%';
  HV.time.textContent = '0:00 / 0:00';
  hvMediaIcon(HV.play, '#i-pause');
  // 默认静音；用户在预览里点播放/喇叭开过声就记住（S.hoverSound），之后预览直接出声
  const wantSound = S.hoverSound === true;
  const isAlbum = !!(it.album && (it.album.files || []).length);
  let v;
  if (isAlbum) {
    // 图文作品：复用大屏那套轮播器（原图 / 视频段 / 背景音乐按素材顺序还原），接口跟 <video> 一样
    HV.elV.hidden = true;
    HV.albumWrap.hidden = false;
    HV.albumWrap.innerHTML = '<img class="haimg" alt="" draggable="false" />' +
      '<video class="haseg" playsinline muted loop preload="auto" hidden></video>' +
      '<audio class="habgm" preload="auto" loop></audio>';
    const ap = makeAlbumPlayer(HV.albumWrap, String(it.id), it.album, 'ha');
    HV.albumApi = ap; v = ap; HV.v = ap;
    hvBindMedia(ap, true);
  } else {
    HV.albumWrap.hidden = true;
    HV.elV.hidden = false;
    v = HV.elV; HV.v = v;
    v.muted = !wantSound;
    v.volume = hvVol();
    v.src = '/media/' + encodeURIComponent(it.id);
  }
  box.hidden = false;
  card.classList.add('hv-on');
  v.muted = !wantSound;
  v.volume = hvVol();
  hvSyncMute();
  if (!wantSound) {
    v.play().catch(() => {});
  } else {
    // 浏览器自动播放策略：没有用户手势时带声音会被拦 → 退回静音继续播（点小喇叭即可开声）
    v.play().then(() => hvSyncMute()).catch(() => {
      if (HV.v !== v) return;
      if (!v.muted) {
        v.muted = true;
        hvSyncMute();
        v.play().catch(() => {});
      }
    });
  }
}

if (el.grid) {
  el.grid.addEventListener('mouseover', (e) => {
    const card = e.target.closest ? e.target.closest('.card') : null;
    if (!card) return;
    if (HV.box && HV.box.contains(e.target)) { clearTimeout(HV.hide); return; }
    if (HV.card === card) { clearTimeout(HV.hide); return; }
    clearTimeout(HV.timer); clearTimeout(HV.hide);
    const it = hvEligible(card);
    if (!it) { if (HV.card) hvHide(); return; }
    if (HV.card && HV.card !== card) hvHide();
    HV.timer = setTimeout(() => {
      const nowIt = hvEligible(card);
      if (!nowIt || !card.matches(':hover')) return;
      hvShow(card, nowIt);
    }, 260);
  });
  el.grid.addEventListener('mouseout', (e) => {
    const card = e.target.closest ? e.target.closest('.card') : null;
    if (!card) return;
    const to = e.relatedTarget;
    if (to && (card.contains(to) || (HV.box && HV.box.contains(to)))) return;
    if (HV.card === card) hvHideSoon();
    else clearTimeout(HV.timer);
  });
}
document.addEventListener('scroll', () => { if (HV.box && !HV.box.hidden) hvHide(); }, true);
window.addEventListener('resize', () => { if (HV.box && !HV.box.hidden) hvHide(); });

/* ══════════════════════════════════════════════════════════
   大屏面板：自定义面板（增删切换/克隆）+ 按视频真实比例无缝拼接多路同时播放
   面板配置存后端（/api/wall，SQLite wall_panels）：多设备/重启都在。
   ══════════════════════════════════════════════════════════ */
const WALL_LAYS = [
  ['auto', '自动'], ['custom', '自定义'], ['1', '单屏'], ['2', '双分'], ['3', '三画面'],
  ['4', '四宫格'], ['6', '六宫格'], ['9', '九宫格'], ['12', '十二格'], ['16', '十六格'], ['25', '二十五格'],
];
const WALL_LAYS_BASE_N = 3;          // 工具条固定常驻到「单屏」；后面的多格档位都在同一行里，由游标左右拖动收起 / 展开
// 固定档位的多种排法：同一格数下可循环切换。layout 存成 '4'（默认）或 '4~1'（格数~行数，如四宫格 1 行 = 1×4）
// 行数 1..格数 都可以（含均分不下的「4+5 两行」「12+13 两行」）：只保留铺满舞台画面 >= WALL_LAY_MIN_COVER 的排法，
// 像 6×1 这种占比极低、明显不合理的会被过滤掉；默认排法始终保留。
const WALL_LAY_MIN_COVER = 0.2;
function wallLayParse(lay) {
  const s = String(lay || 'auto');
  const m = /^([^~]+)~(\d+)(?:~(\d+))?$/.exec(s);
  return (m && (WALL_CAP[m[1]] || m[1] === 'auto'))
    ? { base: m[1], rc: Number(m[2]) || 0, vi: Number(m[3]) || 0 }
    : { base: s, rc: 0, vi: 0 };
}
function wallLayBase(lay) { return wallLayParse(lay).base; }
function wallLayRc(lay) {
  const pr = wallLayParse(lay);
  if (pr.base === 'auto') return (pr.rc >= 1 && pr.rc <= WALL_MAX) ? pr.rc : 0;   // 0 = 自动默认（最满屏）
  if (!WALL_CAP[pr.base]) return 0;
  return (pr.rc >= 1 && pr.rc <= WALL_CAP[pr.base]) ? pr.rc : (WALL_PRESET_ROWS[pr.base] || 1);
}
// 自动变体的第几种（同一行数下可能有多种接近满屏的切法）：0 = 默认/固定档位，1 起 = auto~rc / auto~rc~vi
function wallLayVi(lay) {
  const pr = wallLayParse(lay);
  return (pr.base === 'auto' && pr.rc >= 1) ? Math.max(1, pr.vi || 1) : 0;
}
// 当前舞台尺寸（面板还没布局时按 16:9 估一份）
function wallStageWH() {
  const st = el.wallStage;
  let W = (st && st.clientWidth) || 0, H = (st && st.clientHeight) || 0;
  if (W < 20 || H < 20) { W = 1600; H = 900; }
  return { W, H };
}
function wallAutoArsFor(p) {
  return (((p && p.vids) || [])).map((v) => wallArOf(String(v)));
}
// 排法文案：均分 → '行×列'（2×2 / 1×4）；不均分 → '2行(5+4)'（九宫格 4+5 两行、二十五格 12+13 两行）
// 自动档：rc=0 取默认最满屏排法，rc>=1 取「恰好切成 rc 行」的自动排法
function wallLayGridRows(base, rc, vi) {
  if (base === 'auto') {
    const p = wallCurPanel();
    const ars = wallAutoArsFor(p);
    if (ars.length < 2) return [];
    const wh = wallStageWH();
    const plan = wallAutoPlan(ars, wh.W, wh.H);
    let hit = null;
    if (rc >= 1) {
      const list = plan.byRc[rc] || [];
      hit = list[Math.max(0, (vi || 1) - 1)] || null;
    } else {
      hit = plan.cands[0] || null;
    }
    return hit ? hit.rows.map((r) => r.length) : [];
  }
  const cap = WALL_CAP[base] || 0;
  if (!cap || cap <= 1) return [];
  return wallPresetRows(cap, cap, rc).map((r) => r.length);
}
function wallLayGridName(base, rc, vi) {
  const rows = wallLayGridRows(base, rc, vi);
  if (!rows.length) return '';
  const even = rows.every((x) => x === rows[0]);
  return even ? (rows.length + '×' + rows[0]) : (rows.length + '行(' + rows.join('+') + ')');
}
// 按钮里的紧凑小标记（不均分只写 '5+4'，完整说明在 title / 提示栏）
function wallLayGridShort(base, rc, vi) {
  const rows = wallLayGridRows(base, rc, vi);
  if (!rows.length) return '';
  const even = rows.every((x) => x === rows[0]);
  return even ? (rows.length + '×' + rows[0]) : rows.join('+');
}
// 同一档位的切换顺序：默认排法排第一，其余按当前舞台+这些视频的比例算「画面铺得最满」排前面；
// 铺不满舞台 20% 的排法（如竖屏 6×1 / 4×1）直接剔除。
// 自动档：默认排法 = 全局最满屏的那一种（wallAutoRows），其余只保留「接近满屏」的多种切法（token 列表：'auto' / 'auto~rc' / 'auto~rc~vi'）。
function wallLayOrder(cur) {
  const base = wallLayBase(cur);
  const p = wallCurPanel();
  if (base === 'auto') {
    const ars = wallAutoArsFor(p);
    if (ars.length < 2) return [];
    const wh = wallStageWH();
    const plan = wallAutoPlan(ars, wh.W, wh.H);
    if (!plan.cands.length) return [];
    return plan.cands.map((c, i) => (i === 0 ? 'auto' : c.token));
  }
  const cap = WALL_CAP[base] || 0;
  if (cap <= 1) return [];
  const defRc = WALL_PRESET_ROWS[base] || 1;
  const vids = ((p && p.vids) || []).slice(0, cap);
  const entries = vids.map((v) => ({ vid: v, ar: wallArOf(v) }));
  const wh = wallStageWH();
  const W = wh.W, H = wh.H;
  const maxRc = Math.max(defRc, Math.min(cap, entries.length || cap));
  const scored = [];
  for (let rc = 1; rc <= maxRc; rc++) {
    if (rc === defRc) continue;
    let sc = 0;
    if (entries.length) {
      const rr = wallRuleRects(entries, base + '~' + rc, W, H);
      sc = wallUnionArea(rr) / (W * H);
    }
    if (sc >= WALL_LAY_MIN_COVER) scored.push({ rc, sc });
  }
  scored.sort((a, b) => b.sc - a.sc || a.rc - b.rc);
  return [defRc].concat(scored.map((x) => x.rc));
}
// 当前档位再点一次 → 下一个排法；非固定/自动档位或只有一种合理排法返回 null
function wallLayNext(cur) {
  const base = wallLayBase(cur);
  const order = wallLayOrder(cur);
  if (order.length < 2) return null;
  if (base === 'auto') {
    const pr = wallLayParse(cur);
    const now = (pr.rc >= 1) ? ('auto~' + pr.rc + (pr.vi > 1 ? '~' + pr.vi : '')) : 'auto';
    const i = order.indexOf(now);
    if (i < 0) return 'auto';                         // 旧数据 / 已淘汰的排法：先回默认排法
    return order[(i + 1) % order.length];
  }
  const defRc = order[0];
  let rcNow = wallLayRc(cur);
  if (!rcNow) rcNow = defRc;                          // 固定默认都对应 order[0]
  const i = order.indexOf(rcNow);
  if (i < 0) return base;                             // 旧数据 / 已淘汰的排法：先回默认排法
  const nx = order[(i + 1) % order.length];
  return nx === defRc ? base : base + '~' + nx;
}

const WALL_CAP = { '1': 1, '2': 2, '3': 3, '4': 4, '6': 6, '9': 9, '12': 12, '16': 16, '25': 25 };
const WALL_MAX = 36;
const WALL_PRESET_ROWS = { '1': 1, '2': 1, '3': 1, '4': 2, '6': 2, '9': 3, '12': 3, '16': 4, '25': 5 };
const WALL_STICK = 12;             // 拖到边框后先「卡一下」这么多 px，继续压住才开始贴着边缩小
const WALL_EDGE_HOLD = 260;        // 边缘粘滞：顶到边框后要持续压住这么久（ms）才进入「继续拖就缩小」，手抖碰一下界限不会缩
let WALL_PLAYERS = [];
let WALL_SOUND_VID = '';
let WALL_SHEET_VID = '';
let WALL_LAST_DRAG = 0;
let WALL_BUSY = false;             // 正在拖拽移动 / 拖角缩放 / 滚轮缩放播放框
let WALL_LAY_SW = false;           // 正在切换排列档位 / 同格数排法（防止连点并发）
let wallResize = null;
let wallWheelSaveTimer = 0;
let WALL_WHEEL_MEMS = {};          // 这一轮连续滚轮缩放过、待记住大小的视频（{vid:1}）
let WALL_INFO = { shown: 0, missing: 0, hidden: 0 };
let WALL_LIB_VIDS = [];            // 卡牌库里的视频 id（固定档位放不下、或自定义里被拖进库隐藏的）
let WALL_LAY_SHOW = -1;            // 行内多格档位当前展开几个（0 = 全部收到「单屏」后面；-1 = 默认全部展开）
try { const v = parseInt(localStorage.getItem('dylib_wall_lay_show') || '', 10); if (v >= 0 && v <= 32) WALL_LAY_SHOW = v; } catch (e) {}
let WALL_LAY_MAX = 8;              // 可收起的多格档位数量（2/3/4/6/9/12/16/25）
let WALL_LAY_BTN_W = [];           // 各多格档位按钮宽度缓存（拖动游标时算边界用）
// 拖拽 / 缩放时周围播放框怎么动（联动拖拽条）：'pull' 收紧 / 'off' 默认 / 'magnet' 磁吸 / 'push' 推走 /
// 'squeeze' 挤开（拖到其它视频的交界线自动挤开小缝，松手真正插进去） / 'swap' 交换（位置都不变，拖动到另一个框上松手只交换视频）
const WALL_MODES = ['pull', 'off', 'magnet', 'push', 'squeeze', 'swap'];
let WALL_MODE = 'push';
try {
  const sm = localStorage.getItem('dylib_wall_mode');
  if (WALL_MODES.indexOf(sm) >= 0) WALL_MODE = sm;
  else if (localStorage.getItem('dylib_wall_push') === '0') WALL_MODE = 'off';
} catch (e) {}
// 「记住自定义大小」：勾选后，手动拖四角 / 滚轮放大或缩小过的视频会把大小记到面板（后端 sizes），
// 之后点任意规则排列（自动 / 档位）：记住过大小的视频按记忆大小摆（大的居中、小的放外围），其它视频按规则围绕；
// 取消勾选就清除已记住的大小缓存并恢复原来的均分排列，之后重新勾选要重新调整
let WALL_MEM_SIZE = false;
try { WALL_MEM_SIZE = localStorage.getItem('dylib_wall_memsize') === '1'; } catch (e) {}
// 图文作品里「单独加入面板」的视频段：面板里记成合成 id `<作品id>~s<素材下标>`（与整条图文 `<作品id>` 各自独立）
function wallSegOf(vid) {
  const m = /^([0-9A-Za-z_-]+)~s(\d+)(?:~c\d+)?$/.exec(String(vid || ''));
  return m ? { base: m[1], idx: Number(m[2]) } : null;
}
// 同一个视频/视频段再加一份的面板条目：合成 id `<基础条目>~cN`（N 从 1 起），及去掉后缀的基础条目
function wallEntryBase(vid) { return String(vid || '').replace(/~c\d+$/, ''); }
// 条目 key 对应的原始作品 id（去掉 ~cN 片段副本和 ~sN 图文视频段两层）
function wallEntryVideo(vid) {
  const b = wallEntryBase(vid);
  const m = /^(.+)~s\d+$/.exec(b);
  return m ? m[1] : b;
}
let WALL_ZTOP = 10;                // 叠放次序：最后移动 / 点击的那个播放框 z-index 最高
function wallRaise(cell) {
  if (!cell) return;
  WALL_ZTOP += 1;
  cell.style.zIndex = String(WALL_ZTOP);
}
function wallModeSync() {
  if (el.wallPush) el.wallPush.value = String(Math.max(0, WALL_MODES.indexOf(WALL_MODE)));
  const box = document.getElementById('wallMode');
  if (box) {
    box.dataset.mode = WALL_MODE;
    $$('.wm-ticks span', box).forEach((s) => s.classList.toggle('on', s.dataset.wm === WALL_MODE));
  }
  if (el.wallStage) {
    el.wallStage.dataset.wmode = WALL_MODE;
    if (WALL_MODE !== 'swap') $$('.wswap-over', el.wallStage).forEach((c) => c.classList.remove('wswap-over'));
  }
  if (WALL_MODE !== 'squeeze') wallGapHide();
}

// 每个作品的实际宽高比（w/h）：从 <video> / 图片元数据读一次就记住
const WALL_AR = {};
try { Object.assign(WALL_AR, JSON.parse(localStorage.getItem('dylib_wall_ar') || '{}') || {}); } catch (e) {}
function wallArSave() { try { localStorage.setItem('dylib_wall_ar', JSON.stringify(WALL_AR)); } catch (e) {} }
function wallArOf(vid) {
  const a = Number(WALL_AR[vid]);
  return (a > 0.1 && a < 10) ? a : 0.5625;
}
function wallSetAr(vid, ar) {
  if (!(ar > 0.1 && ar < 10)) return false;
  if (Math.abs(wallArOf(vid) - ar) < 0.004) return false;
  WALL_AR[vid] = ar; wallArSave();
  return true;
}

// 把若干行（每行是若干连续视频的下标）按各自宽高比排到 W×H 的舞台里：
//   · 同一行等高、左右无缝拼接；每个框 宽 = 高 × 视频宽高比 → 框就是视频比例，框里没有黑边
//   · 整组行等比缩放到宽或高刚好撑满舞台、居中摆放；剩余的是舞台黑底，不塞进播放框
function wallPlaceRows(rows, ars, W, H) {
  const rowA = [];
  rows.forEach((r) => { let a = 0; r.forEach((i) => { a += ars[i] || 0; }); if (a > 0) rowA.push(a); });
  if (!rowA.length || !(W > 0) || !(H > 0)) return { rects: [], cover: 0 };
  let T = 0;
  rowA.forEach((a) => { T += 1 / a; });
  const fullW = H >= W * T;                    // 行都铺满宽度时总高度放得下吗
  const rowW = fullW ? W : W * (H / (W * T));
  const hs = rowA.map((a) => rowW / a);
  let totalH = 0; hs.forEach((h) => { totalH += h; });
  let y = Math.max(0, (H - totalH) / 2);
  const rects = new Array(ars.length);
  let ri = 0, used = 0;
  rows.forEach((r) => {
    let a = 0; r.forEach((i) => { a += ars[i] || 0; });
    if (!(a > 0)) return;
    const h = hs[ri++];
    let x = Math.max(0, (W - rowW) / 2);
    r.forEach((i) => {
      const w = (ars[i] || 0) * h;
      rects[i] = { x, y, w, h };
      used += w * h;
      x += w;
    });
    y += h;
  });
  for (let i = 0; i < rects.length; i++) if (!rects[i]) rects[i] = { x: 0, y: 0, w: 0, h: 0 };
  return { rects, cover: Math.min(1, used / (W * H)) };
}

// 一种「行切法」铺满舞台的程度：1 = 完全铺满，越接近 1 黑边越少
function wallRowsScore(rows, ars, W, H) {
  let T = 0;
  for (let k = 0; k < rows.length; k++) {
    let a = 0;
    for (let j = 0; j < rows[k].length; j++) a += ars[rows[k][j]] || 0;
    if (!(a > 0)) return -1;
    T += 1 / a;
  }
  const R = (W * T) / H;
  return Math.min(R, 1 / R);
}

// 自动排列：挑画面占比最大的行切法（视频少时穷举所有切法；视频多时贪心爬山，避免指数爆炸）
function wallAutoRows(ars, W, H) {
  const n = ars.length;
  if (!n) return [];
  if (n === 1) return [[0]];
  if (n <= 14) {
    let best = null, bestScore = -1, bestRows = 0;
    const total = 1 << (n - 1);
    for (let mask = 0; mask < total; mask++) {
      const rows = [];
      let cur = [0];
      for (let i = 1; i < n; i++) {
        if (mask & (1 << (i - 1))) { rows.push(cur); cur = [i]; } else cur.push(i);
      }
      rows.push(cur);
      const score = wallRowsScore(rows, ars, W, H);
      if (score < 0) continue;
      if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && rows.length < bestRows)) {
        best = rows; bestScore = score; bestRows = rows.length;
      }
    }
    return best || [[0]];
  }
  // 视频多（12 / 16 / 25 / 36 个）：从「全在一行」不断找最优的一刀切开；
  // 再从「一行一个」不断找最优的合并；两套结果取画面占比更大的那个
  let bestA = [ars.map((_, i) => i)], scoreA = wallRowsScore(bestA, ars, W, H);
  {
    let rows = bestA.map((r) => r.slice());
    for (let step = 0; step < n && scoreA < 1 - 1e-6; step++) {
      let pick = null, pickScore = scoreA;
      for (let ri = 0; ri < rows.length; ri++) {
        const row = rows[ri];
        for (let cut = 1; cut < row.length; cut++) {
          const cand = rows.slice(0, ri).concat([row.slice(0, cut), row.slice(cut)], rows.slice(ri + 1));
          const sc = wallRowsScore(cand, ars, W, H);
          if (sc > pickScore + 1e-9) { pickScore = sc; pick = cand; }
        }
      }
      if (!pick) break;
      rows = pick; scoreA = pickScore;
    }
    bestA = rows;
  }
  let bestB = null, scoreB = -1;
  {
    let rows = ars.map((_, i) => [i]);
    let sc = wallRowsScore(rows, ars, W, H);
    while (rows.length > 1) {
      let pick = null, pickScore = sc;
      for (let ri = 0; ri + 1 < rows.length; ri++) {
        const cand = rows.slice(0, ri).concat([rows[ri].concat(rows[ri + 1])], rows.slice(ri + 2));
        const s2 = wallRowsScore(cand, ars, W, H);
        if (s2 > pickScore + 1e-9) { pickScore = s2; pick = cand; }
      }
      if (!pick) break;
      rows = pick; sc = pickScore;
    }
    bestB = rows; scoreB = sc;
  }
  return scoreB > scoreA + 1e-9 ? bestB : bestA;
}

// 指定行数的自动排列：在「恰好切成 rc 行」的前提下挑画面铺得最满的切法（自动档再点切换用）
function wallAutoRowsRc(ars, W, H, rc) {
  const n = ars.length;
  if (!n) return [];
  const k = Math.max(1, Math.min(n, Math.round(Number(rc) || 1)));
  if (k === 1) return [ars.map((_, i) => i)];
  if (k === n) return ars.map((_, i) => [i]);
  if (n <= 14) {
    let best = null, bestScore = -1;
    const rows = [];
    const rec = (start, left) => {
      if (left === 1) {
        const row = [];
        for (let i = start; i < n; i++) row.push(i);
        rows.push(row);
        const sc = wallRowsScore(rows, ars, W, H);
        if (sc > bestScore + 1e-9) { bestScore = sc; best = rows.map((r) => r.slice()); }
        rows.pop();
        return;
      }
      for (let end = start + 1; end <= n - left + 1; end++) {
        const row = [];
        for (let i = start; i < end; i++) row.push(i);
        rows.push(row);
        rec(end, left - 1);
        rows.pop();
      }
    };
    rec(0, k);
    return best || wallPresetRows(n, n, k);
  }
  // 视频多：先取不限制行数的最优切法，再贪心拆 / 并到恰好 k 行，最后微调分界位置
  let rows = wallAutoRows(ars, W, H).map((r) => r.slice());
  let sc = wallRowsScore(rows, ars, W, H);
  while (rows.length < k) {
    let pick = null, ps = -1;
    for (let ri = 0; ri < rows.length; ri++) {
      const row = rows[ri];
      if (row.length < 2) continue;
      for (let cut = 1; cut < row.length; cut++) {
        const cand = rows.slice(0, ri).concat([row.slice(0, cut), row.slice(cut)], rows.slice(ri + 1));
        const s2 = wallRowsScore(cand, ars, W, H);
        if (s2 > ps + 1e-9) { ps = s2; pick = cand; }
      }
    }
    if (!pick) return wallPresetRows(n, n, k);
    rows = pick.map((x) => x.slice()); sc = ps;
  }
  while (rows.length > k) {
    let pick = null, ps = -1;
    for (let ri = 0; ri + 1 < rows.length; ri++) {
      const cand = rows.slice(0, ri).concat([rows[ri].concat(rows[ri + 1])], rows.slice(ri + 2));
      const s2 = wallRowsScore(cand, ars, W, H);
      if (s2 > ps + 1e-9) { ps = s2; pick = cand; }
    }
    if (!pick) break;
    rows = pick.map((x) => x.slice()); sc = ps;
  }
  // 相邻行分界往两边挪一格试试能不能更满
  for (let guard = 0; guard < 2 * n; guard++) {
    let changed = false;
    for (let r = 0; r + 1 < rows.length; r++) {
      if (rows[r].length > 1) {
        const cand = rows.map((x) => x.slice());
        cand[r + 1].unshift(cand[r].pop());
        const s2 = wallRowsScore(cand, ars, W, H);
        if (s2 > sc + 1e-9) { rows = cand; sc = s2; changed = true; continue; }
      }
      if (rows[r + 1].length > 1) {
        const cand = rows.map((x) => x.slice());
        cand[r].push(cand[r + 1].shift());
        const s2 = wallRowsScore(cand, ars, W, H);
        if (s2 > sc + 1e-9) { rows = cand; sc = s2; changed = true; }
      }
    }
    if (!changed) break;
  }
  return rows;
}
// 自动档的全部候选排法：只保留「接近满屏」的方案（画面占比 >= 最满屏方案的 85%，且不低于 55%），
// 不再保留铺不满、占一堆空白面板的排法（例如竖屏 9 个视频切 1 行只占 37%、切 3 行只占 30%）。
// 每种候选是一种不同的切法（不同行数 / 不同分界 / 不同分组），按画面占比降序；第一条就是默认 'auto'（全局最满屏）。
const WALL_AUTO_NEAR = 0.85;         // 至少要有最满屏方案 85% 的画面占比
const WALL_AUTO_NEAR_MIN = 0.55;     // 绝对下限：最满屏本身较低（怪比例）时按相对值筛，但不低于它
const WALL_AUTO_MAX_CANDS = 8;       // 最多保留几种（再点循环时按钮切换不会点太久）
function wallAutoNearParts(ars, W, H) {
  const n = ars.length;
  const bestRows = wallAutoRows(ars, W, H);
  const bestScore = wallRowsScore(bestRows, ars, W, H);
  if (!(bestScore > 0)) return [];
  const thr = Math.max(bestScore * WALL_AUTO_NEAR, Math.min(bestScore, WALL_AUTO_NEAR_MIN));
  const seen = new Set();
  const parts = [];
  const bestSig = bestRows.map((r) => r.join(',')).join('|');
  const add = (rows, isBest) => {
    if (!rows || !rows.length) return;
    const sig = rows.map((r) => r.join(',')).join('|');
    if (seen.has(sig)) return;
    const sc = wallRowsScore(rows, ars, W, H);
    if (!(sc >= thr - 1e-9)) return;
    seen.add(sig);
    parts.push({ rc: rows.length, rows: rows.map((r) => r.slice()), score: sc, sig, best: !!isBest || sig === bestSig });
  };
  add(bestRows, true);
  if (n <= 14) {
    // 视频少：穷举所有连续切法（2^(n-1) 种），只要接近满屏的都留下
    const total = 1 << (n - 1);
    for (let mask = 0; mask < total; mask++) {
      const rows = [];
      let cur = [0];
      for (let i = 1; i < n; i++) {
        if (mask & (1 << (i - 1))) { rows.push(cur); cur = [i]; } else cur.push(i);
      }
      rows.push(cur);
      add(rows, false);
    }
  } else {
    // 视频多：在最优切法附近做局部变化（挪分界 / 换行序 / 拆行 / 并相邻行），挑出同样接近满屏的几种
    const variants = [];
    const push = (rows) => variants.push(rows.map((r) => r.slice()));
    for (let r = 0; r + 1 < bestRows.length; r++) {
      for (let d = 1; d <= 2; d++) {
        if (bestRows[r].length > d) {
          const rows = bestRows.map((x) => x.slice());
          const moved = rows[r].splice(rows[r].length - d, d);
          rows[r + 1] = moved.concat(rows[r + 1]);
          push(rows);
        }
        if (bestRows[r + 1].length > d) {
          const rows = bestRows.map((x) => x.slice());
          const moved = rows[r + 1].splice(0, d);
          rows[r] = rows[r].concat(moved);
          push(rows);
        }
      }
    }
    for (let r = 0; r + 1 < bestRows.length; r++) {
      const rows = bestRows.map((x) => x.slice());
      const tmp = rows[r]; rows[r] = rows[r + 1]; rows[r + 1] = tmp;
      push(rows);
    }
    for (let r = 0; r < bestRows.length; r++) {
      const row = bestRows[r];
      if (row.length >= 2) {
        for (let cut = 1; cut < row.length; cut++) {
          push(bestRows.slice(0, r).concat([row.slice(0, cut), row.slice(cut)], bestRows.slice(r + 1)));
        }
      }
      if (r + 1 < bestRows.length) {
        push(bestRows.slice(0, r).concat([row.concat(bestRows[r + 1])], bestRows.slice(r + 2)));
      }
    }
    variants.forEach((rows) => add(rows, false));
  }
  // 默认（全局最满屏）永远排第一；其余按画面占比降序，同分按行数少→多、切法字典序，保证每次结果稳定
  parts.sort((a, b) => (b.best ? 1 : 0) - (a.best ? 1 : 0) || b.score - a.score || a.rc - b.rc
    || (a.sig < b.sig ? -1 : (a.sig > b.sig ? 1 : 0)));
  if (parts.length > WALL_AUTO_MAX_CANDS) parts.length = WALL_AUTO_MAX_CANDS;
  // 同一行数下按出现顺序编号（第 1 种用 'auto~rc'，第 2 种起 'auto~rc~2'、'auto~rc~3'…）；第一种（全局默认）用 'auto'
  const count = {};
  parts.forEach((c, i) => {
    count[c.rc] = (count[c.rc] || 0) + 1;
    c.vi = count[c.rc];
    c.token = c.vi === 1 ? ('auto~' + c.rc) : ('auto~' + c.rc + '~' + c.vi);
    if (i === 0) c.token = 'auto';
  });
  return parts;
}
let WALL_AUTO_PLAN = { key: '', cands: [], byRc: {} };
function wallAutoPlan(ars, W, H) {
  const key = Math.round(W) + 'x' + Math.round(H) + '|' + ars.map((a) => (+a).toFixed(3)).join(',');
  if (WALL_AUTO_PLAN.key === key) return WALL_AUTO_PLAN;
  const cands = wallAutoNearParts(ars, W, H);
  const byRc = {};
  cands.forEach((c) => { (byRc[c.rc] = byRc[c.rc] || []).push(c); });
  WALL_AUTO_PLAN = { key, cands, byRc };
  return WALL_AUTO_PLAN;
}
// 给定排列档位（自动 / auto~rc / auto~rc~vi / 固定档位）给一组宽高比算行切法
function wallRowsFor(lay, ars, W, H) {
  const base = wallLayBase(lay);
  const cap = WALL_CAP[base] || 0;
  if (cap) return wallPresetRows(cap, ars.length, wallLayRc(lay));
  if (base === 'auto') {
    const plan = wallAutoPlan(ars, W, H);
    const rc = wallLayRc(lay), vi = wallLayVi(lay);
    if (rc >= 1) {
      const list = plan.byRc[rc] || [];
      const c = list[Math.max(0, vi - 1)];
      if (c) return c.rows.map((r) => r.slice());
    }
    if (plan.cands[0]) return plan.cands[0].rows.map((r) => r.slice());
  }
  return wallAutoRows(ars, W, H);
}

// 固定档位（1/2/3/4/6/9/12/16/25）：按档位行数（或同格数变体指定的行数 rcOpt）把视频尽量均分到各行，仍按各自宽高比排、不裁剪
function wallPresetRows(cap, n, rcOpt) {
  const def = WALL_PRESET_ROWS[String(cap)] || 1;
  let rc = Number(rcOpt) || def;
  if (!(rc >= 1)) rc = def;
  if (n > 0) rc = Math.min(rc, n);
  const rows = [];
  let left = n, idx = 0;
  for (let r = 0; r < rc && left > 0; r++) {
    const cnt = Math.ceil(left / (rc - r));
    const row = [];
    for (let k = 0; k < cnt; k++) row.push(idx++);
    rows.push(row);
    left -= cnt;
  }
  return rows;
}

// 若干矩形的并集面积（把彼此重叠的部分只算一次）——「画面占 X%」用它算
function wallUnionArea(rects) {
  if (!rects.length) return 0;
  const xs = [];
  rects.forEach((r) => { if (r.w > 0 && r.h > 0) { xs.push(r.x, r.x + r.w); } });
  xs.sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const x0 = xs[i], x1 = xs[i + 1];
    if (x1 - x0 < 0.01) continue;
    const iv = [];
    rects.forEach((r) => { if (r.w > 0 && r.h > 0 && r.x < x1 && r.x + r.w > x0) iv.push([r.y, r.y + r.h]); });
    if (!iv.length) continue;
    iv.sort((a, b) => a[0] - b[0]);
    let hy = 0, cy0 = iv[0][0], cy1 = iv[0][1];
    for (let j = 1; j < iv.length; j++) {
      if (iv[j][0] > cy1) { hy += cy1 - cy0; cy0 = iv[j][0]; cy1 = iv[j][1]; }
      else if (iv[j][1] > cy1) cy1 = iv[j][1];
    }
    hy += cy1 - cy0;
    area += (x1 - x0) * hy;
  }
  return area;
}

/* ── 自定义拖拽 / 缩放：位置快照 + 「挤开」求解 ── */
function wallSnapRects() {
  const st = el.wallStage, sr = st.getBoundingClientRect();
  const map = new Map();
  $$('.wcell[data-vid]', st).forEach((c) => {
    const r = c.getBoundingClientRect();
    map.set(c.dataset.vid, { x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height });
  });
  return map;
}
function wallSetRect(c, r) {
  c.style.left = Math.max(0, r.x).toFixed(2) + 'px';
  c.style.top = Math.max(0, r.y).toFixed(2) + 'px';
  c.style.width = Math.max(0, r.w).toFixed(2) + 'px';
  c.style.height = Math.max(0, r.h).toFixed(2) + 'px';
}
function wallOv(a, b) {
  return {
    ox: Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
    oy: Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y),
  };
}

/* ── 「记住自定义大小」：记住手动放大/缩小过的视频 → 规则排列时大的居中、小的放外围，其它按规则围绕 ── */
// 把记住过大小的视频按记忆大小（归一化宽 × 舞台宽、保持视频比例）摆成居中的一簇：
// 最大的放正中，其次的挨着它（右/左/下/上），越小越靠外；最后整簇在舞台里居中。返回 { rects:{下标:矩形}, bbox }
function wallMemCluster(entries, mainIdx, sizes, W, H) {
  const items = [];
  mainIdx.forEach((i) => {
    const e = entries[i], s = sizes[e.vid];
    const sw = Number(s && s.w);
    if (!(sw > 0.02 && sw < 1.5)) return;
    const ar = Math.max(0.1, e.ar);
    let w = Math.max(Math.min(64, W), Math.min(W, sw * W));
    let h = w / ar;
    if (h > H) { h = H; w = h * ar; }
    items.push({ i, w, h });
  });
  if (!items.length) return null;
  items.sort((a, b) => (b.w * b.h) - (a.w * a.h) || (b.w - a.w));
  const placed = [];
  items.forEach((it, k) => {
    if (!k) {
      it.x = Math.max(0, (W - it.w) / 2);
      it.y = Math.max(0, (H - it.h) / 2);
    } else {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      placed.forEach((q) => {
        x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y);
        x1 = Math.max(x1, q.x + q.w); y1 = Math.max(y1, q.y + q.h);
      });
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const cands = [
        { x: x1, y: cy - it.h / 2 },              // 右
        { x: x0 - it.w, y: cy - it.h / 2 },       // 左
        { x: cx - it.w / 2, y: y1 },              // 下
        { x: cx - it.w / 2, y: y0 - it.h },       // 上
      ];
      let best = null;
      cands.forEach((c) => {
        const x = Math.max(0, Math.min(W - it.w, c.x));
        const y = Math.max(0, Math.min(H - it.h, c.y));
        const r = { x, y, w: it.w, h: it.h };
        let ov = 0;
        placed.forEach((q) => {
          const o = wallOv(r, q);
          if (o.ox > 0.4 && o.oy > 0.4) ov += o.ox * o.oy;
        });
        const pushed = Math.abs(x - c.x) + Math.abs(y - c.y);
        const bx = Math.max(x1, x + it.w) - Math.min(x0, x);
        const by = Math.max(y1, y + it.h) - Math.min(y0, y);
        const score = ov * 4000 + pushed * 20 + bx * by;
        if (!best || score < best.score) best = { score, x, y };
      });
      it.x = best.x; it.y = best.y;
    }
    placed.push(it);
  });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  placed.forEach((q) => {
    x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y);
    x1 = Math.max(x1, q.x + q.w); y1 = Math.max(y1, q.y + q.h);
  });
  const dx = Math.max(-x0, Math.min(W - x1, W / 2 - (x0 + x1) / 2));
  const dy = Math.max(-y0, Math.min(H - y1, H / 2 - (y0 + y1) / 2));
  const rects = {};
  placed.forEach((q) => { rects[q.i] = { x: q.x + dx, y: q.y + dy, w: q.w, h: q.h }; });
  return { rects, bbox: { x0: x0 + dx, y0: y0 + dy, x1: x1 + dx, y1: y1 + dy } };
}
// 面板里勾选了「精选」的视频（Set）
function wallFeatSet() {
  const p = wallCurPanel();
  return new Set(((p && p.feats) || []).map(String));
}
// 精选优先：不改每行的格数，只把精选视频与非精选视频对调（跨行 / 同行都行），
// 让精选尽可能拿到更大的播放框，并且尽量靠近舞台正中间：
//   目标 1 = 精选视频面积之和最大；目标 2（面积相同）= 精选中心离舞台中心最近；目标 3 = 总覆盖更大
// （没有精选 / 全是精选时直接按原样排）
function wallFeatRows(rows, entries, feats, W, H) {
  const n = entries.length;
  const ars = entries.map((e) => e.ar);
  const isFeat = entries.map((e) => feats.has(String(e.vid)));
  const nf = isFeat.filter(Boolean).length;
  const evalR = (rr) => {
    const rects = wallPlaceRows(rr, ars, W, H).rects;
    let fa = 0, tot = 0, dist = 0;
    const cx0 = W / 2, cy0 = H / 2;
    for (let i = 0; i < n; i++) {
      const r = rects[i] || { x: 0, y: 0, w: 0, h: 0 };
      const a = (r.w > 0 && r.h > 0) ? r.w * r.h : 0;
      tot += a;
      if (isFeat[i]) {
        fa += a;
        const dx = ((r.x + r.w / 2) - cx0) / Math.max(1, W);
        const dy = ((r.y + r.h / 2) - cy0) / Math.max(1, H);
        dist += dx * dx + dy * dy;
      }
    }
    return { fa, tot, dist, rects };
  };
  if (!nf || nf === n || rows.length < 1) {
    const ev = evalR(rows);
    return { rows, rects: ev.rects };
  }
  let cur = rows.map((r) => r.slice());
  let best = evalR(cur);
  const better = (ev, b) => {
    if (ev.fa > b.fa + 1e-3) return true;
    if (ev.fa < b.fa - 1e-3) return false;
    if (ev.dist < b.dist - 1e-7) return true;          // 精选面积一样大 → 更居中
    if (ev.dist > b.dist + 1e-7) return false;
    return ev.tot > b.tot + 1;
  };
  for (let it = 0; it < 20; it++) {
    let moved = false;
    const rowOf = (idx) => { for (let r = 0; r < cur.length; r++) if (cur[r].indexOf(idx) >= 0) return r; return -1; };
    for (let f = 0; f < n; f++) {
      if (!isFeat[f]) continue;
      for (let g = 0; g < n; g++) {
        if (isFeat[g]) continue;
        const rf = rowOf(f), rg = rowOf(g);
        if (rf < 0 || rg < 0) continue;
        const cand = cur.map((r) => r.slice());
        if (rf === rg) {
          // 同一行内换位置：面积不变，只是让精选挪到更靠中间的那一列
          const row = cand[rf];
          const iF = row.indexOf(f), iG = row.indexOf(g);
          if (iF < 0 || iG < 0) continue;
          row[iF] = g; row[iG] = f;
        } else {
          cand[rf][cand[rf].indexOf(f)] = g;
          cand[rg][cand[rg].indexOf(g)] = f;
        }
        const ev = evalR(cand);
        if (better(ev, best)) { cur = cand; best = ev; moved = true; }
      }
    }
    if (!moved) break;
  }
  return { rows: cur, rects: best.rects };
}
// 「记住大小」时其余没设定大小的视频怎么分到簇四周的空带里：
// 逐个试放到每条空带，挑「最小框最大（不出现超小框）→ 大小差异最小 → 覆盖最大 → 各带格数尽量均衡」的放法；
// 精选视频排前面先挑好的位置；带内再用 wallFeatRows 把大框让给精选。
function wallPlaceRestInBands(rest, entries, bands, lay, W, H) {
  const feats = wallFeatSet();
  const orderIdx = rest.slice().sort((a, b) =>
    (feats.has(String(entries[b].vid)) ? 1 : 0) - (feats.has(String(entries[a].vid)) ? 1 : 0));
  const lists = bands.map(() => []);
  const cache = bands.map(() => null);
  const layoutBand = (bi, list) => {
    const b = bands[bi];
    const sub = list.map((i) => entries[i]);
    const ars = sub.map((e) => e.ar);
    const rows = wallRowsFor(lay, ars, b.w, b.h);
    const fx = wallFeatRows(rows, sub, feats, b.w, b.h);
    return { rects: fx.rects };
  };
  const metrics = (allLists, curCache) => {
    let minA = Infinity, maxA = 0, tot = 0, cnt = 0, maxCnt = 0;
    allLists.forEach((list, bi) => {
      maxCnt = Math.max(maxCnt, list.length);
      const c = curCache[bi];
      if (!c || !list.length) return;
      for (let k = 0; k < list.length; k++) {
        const r = c.rects[k] || { w: 0, h: 0 };
        const a = r.w * r.h;
        if (a < minA) minA = a;
        if (a > maxA) maxA = a;
        tot += a; cnt++;
      }
    });
    if (!cnt) return { minA: 0, disp: 1, tot: 0, maxCnt: 0 };
    return { minA, disp: maxA / Math.max(1e-6, minA), tot, maxCnt };
  };
  const rel = (a, b) => Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(a), Math.abs(b));
  const better = (a, b) => {
    if (!b) return true;
    if (!rel(a.minA, b.minA)) return a.minA > b.minA;
    if (!rel(a.disp, b.disp)) return a.disp < b.disp;
    if (!rel(a.tot, b.tot)) return a.tot > b.tot;
    return a.maxCnt < b.maxCnt;
  };
  orderIdx.forEach((idx) => {
    let pickBi = -1, pickCache = null, pickM = null;
    for (let bi = 0; bi < bands.length; bi++) {
      const trial = lists[bi].concat([idx]);
      const cacheT = layoutBand(bi, trial);
      const cacheAll = cache.slice(); cacheAll[bi] = cacheT;
      const listsAll = lists.slice(); listsAll[bi] = trial;
      const m = metrics(listsAll, cacheAll);
      if (better(m, pickM)) { pickM = m; pickBi = bi; pickCache = cacheT; }
    }
    if (pickBi < 0) return;
    lists[pickBi].push(idx);
    cache[pickBi] = pickCache;
  });
  const out = {};
  bands.forEach((b, bi) => {
    const list = lists[bi], c = cache[bi];
    if (!c) return;
    list.forEach((idx, k) => {
      const r = c.rects[k] || { x: 0, y: 0, w: 0, h: 0 };
      out[idx] = { x: b.x + r.x, y: b.y + r.y, w: r.w, h: r.h };
    });
  });
  // 均分剩余空间：空带大小/形状不一样时，个别格子会明显比别人大（例如一边 1 个、另一边 2 个）；
  // 以「非精选格里偏小的那档（下中位数）」为基准，把明显偏大的非精选格按比例缩小（居中留在原槽位），
  // 让其余视频大小差距不超过 ~20%，不出现「别人很小、它超大」；精选视频保持大框（精选优先），比例不变。
  const keys = Object.keys(out).map(Number);
  const nonFeat = keys.filter((i) => !feats.has(String(entries[i].vid)));
  if (nonFeat.length > 1) {
    const ar = nonFeat.map((i) => out[i].w * out[i].h).sort((a, b) => a - b);
    const baseA = ar[Math.floor((ar.length - 1) / 2)];
    if (baseA > 0 && isFinite(baseA)) {
      const cap = baseA * 1.2;
      nonFeat.forEach((i) => {
        const r = out[i];
        const a = r.w * r.h;
        if (a > cap) {
          const k = Math.sqrt(cap / a);
          const nw = r.w * k, nh = r.h * k;
          out[i] = { x: r.x + (r.w - nw) / 2, y: r.y + (r.h - nh) / 2, w: nw, h: nh };
        }
      });
    }
  }
  return out;
}
// 按规则（自动 / 档位）给 entries 算矩形；有「记住大小」的视频时：
//   1) 这些视频按记忆大小摆成居中一簇（大的居中、小的往外）
//   2) 其余没设定过的视频铺在簇四周的空带里（按「大小尽量均分、不缩成超小框」分配，带内再按规则排）
// 没有记住大小时：按档位/自动规则排；勾了「精选」的视频优先拿更大的框。
function wallRuleRects(entries, lay, W, H) {
  const layBase = wallLayBase(lay);
  const n = entries.length;
  const rects = new Array(n);
  const p = wallCurPanel();
  const sizes = (WALL_MEM_SIZE && p && p.sizes && typeof p.sizes === 'object') ? p.sizes : null;
  const mainIdx = [], restIdx = [];
  if (sizes) {
    entries.forEach((e, i) => {
      const sw = Number((sizes[e.vid] || {}).w);
      if (sw > 0.02 && sw < 1.5) mainIdx.push(i); else restIdx.push(i);
    });
  }
  const cl = (sizes && mainIdx.length) ? wallMemCluster(entries, mainIdx, sizes, W, H) : null;
  if (cl) {
    Object.keys(cl.rects).forEach((k) => { rects[Number(k)] = cl.rects[k]; });
    const bb = cl.bbox;
    const rest = restIdx.slice();
    if (rest.length) {
      const MINB = 42;                           // 空带太窄（放不下视频）就不当可用区域
      const bands = [];
      if (bb.x0 >= MINB) bands.push({ x: 0, y: 0, w: bb.x0, h: H });
      if (W - bb.x1 >= MINB) bands.push({ x: bb.x1, y: 0, w: W - bb.x1, h: H });
      if (bb.y0 >= MINB) bands.push({ x: bb.x0, y: 0, w: Math.max(0, bb.x1 - bb.x0), h: bb.y0 });
      if (H - bb.y1 >= MINB) bands.push({ x: bb.x0, y: bb.y1, w: Math.max(0, bb.x1 - bb.x0), h: H - bb.y1 });
      if (bands.length) {
        const out = wallPlaceRestInBands(rest, entries, bands, lay, W, H);
        Object.keys(out).forEach((k) => { rects[Number(k)] = out[k]; });
      } else {
        // 四周完全没空带（主视频太大）：其余视频只能退回整舞台规则排列
        const sub = rest.map((i) => entries[i]);
        const ars = sub.map((e) => e.ar);
        const rows = wallRowsFor(lay, ars, W, H);
        const fx = wallFeatRows(rows, sub, wallFeatSet(), W, H);
        rest.forEach((i, j) => { rects[i] = fx.rects[j] || { x: 0, y: 0, w: 0, h: 0 }; });
      }
    }
    for (let i = 0; i < n; i++) if (!rects[i]) rects[i] = { x: 0, y: 0, w: 0, h: 0 };
    return rects;
  }
  const ars = entries.map((e) => e.ar);
  const rows = wallRowsFor(lay, ars, W, H);
  const fx = wallFeatRows(rows, entries, wallFeatSet(), W, H);
  entries.forEach((e, i) => { rects[i] = fx.rects[i] || { x: 0, y: 0, w: 0, h: 0 }; });
  return rects;
}
// 把 target 从 other 旁边推开：先沿穿透更浅的轴推；方向优先取「远离对方中心」，中心重合时取「远离移动框中心」；
// 顶到舞台边推不动就改推另一条轴。返回实际挪动的像素。
function wallPushOne(target, other, anchor, W, H) {
  const x0 = target.x, y0 = target.y;
  const tc = { x: target.x + target.w / 2, y: target.y + target.h / 2 };
  const oc = { x: other.x + other.w / 2, y: other.y + other.h / 2 };
  const o0 = wallOv(target, other);
  if (!(o0.ox > 0.4 && o0.oy > 0.4)) return 0;
  const axes = o0.ox <= o0.oy ? ['x', 'y'] : ['y', 'x'];
  for (let ai = 0; ai < 2; ai++) {
    const ax = axes[ai];
    const o = wallOv(target, other);
    const need = ax === 'x' ? o.ox : o.oy;
    if (need <= 0.4) break;
    let dir = ax === 'x' ? Math.sign(tc.x - oc.x) : Math.sign(tc.y - oc.y);
    if (!dir) dir = ax === 'x' ? (Math.sign(tc.x - anchor.x) || 1) : (Math.sign(tc.y - anchor.y) || 1);
    if (ax === 'x') target.x = Math.max(0, Math.min(W - target.w, target.x + dir * (need + 0.8)));
    else target.y = Math.max(0, Math.min(H - target.h, target.y + dir * (need + 0.8)));
  }
  return Math.abs(target.x - x0) + Math.abs(target.y - y0);
}
// 以移动框中心为圆心，把与它重叠的、以及被连锁推过去又撞到别人的播放框向四周推开。
// snap = 起手时各框位置；moverVid 的矩形用 moverRect。返回新的位置表（不直接改 DOM）。
function wallPushSolve(snap, moverVid, moverRect, W, H) {
  const rects = new Map();
  snap.forEach((r, vid) => rects.set(vid, { x: r.x, y: r.y, w: r.w, h: r.h }));
  const mover = { x: moverRect.x, y: moverRect.y, w: moverRect.w, h: moverRect.h };
  rects.set(moverVid, mover);
  const anchor = { x: mover.x + mover.w / 2, y: mover.y + mover.h / 2 };
  const others = [...rects.keys()].filter((k) => k !== moverVid);
  const distTo = (r) => Math.hypot((r.x + r.w / 2) - anchor.x, (r.y + r.h / 2) - anchor.y);
  for (let it = 0; it < 60; it++) {
    let moved = 0;
    others.sort((a, b) => distTo(rects.get(a)) - distTo(rects.get(b)));
    for (let i = 0; i < others.length; i++) {
      const A = rects.get(others[i]);
      const om = wallOv(A, mover);
      if (om.ox > 0.4 && om.oy > 0.4) moved += wallPushOne(A, mover, anchor, W, H);
    }
    for (let i = 0; i < others.length; i++) {
      for (let j = 0; j < others.length; j++) {
        if (i === j) continue;
        const A = rects.get(others[i]), B = rects.get(others[j]);
        const o = wallOv(A, B);
        if (!(o.ox > 0.4 && o.oy > 0.4)) continue;
        // 两个都在动的框相撞：把离移动框中心更远的那个往更远处推
        const aFar = distTo(A) >= distTo(B);
        moved += wallPushOne(aFar ? A : B, aFar ? B : A, anchor, W, H);
      }
    }
    if (moved < 0.3) break;
  }
  return rects;
}
/* ── 「收紧 / 磁吸 / 吸附」求解：把周围的播放框往移动框吸、合拢空隙；已经压在一起的不硬拽开 ── */
// 两个方向都吸：正对着的（另一轴有重叠）往移动框贴；斜对角（两轴都有缝）横竖一起收，收到贴着移动框的角；
// 中间挡着别的框就停在它边上（挡路的框也会被一起吸走，连锁收拢，不会只吸住挨着的那一个）
function wallPullOne(rect, mover, all, W, H) {
  let moved = 0;
  for (let axI = 0; axI < 2; axI++) {
    const ax = axI === 0 ? 'x' : 'y';
    const ov = wallOv(rect, mover);
    if (ov.ox > 0.4 && ov.oy > 0.4) return moved;    // 已经和移动框叠住了，不硬拽
    const rl = ax === 'x' ? rect.x : rect.y;
    const rs = ax === 'x' ? rect.w : rect.h;
    const ml = ax === 'x' ? mover.x : mover.y;
    const ms = ax === 'x' ? mover.w : mover.h;
    let gap = 0, dir = 0;
    if (rl + rs <= ml + 0.4) { gap = ml - (rl + rs); dir = 1; }
    else if (rl >= ml + ms - 0.4) { gap = rl - (ml + ms); dir = -1; }
    if (!(gap > 0.4)) continue;
    const p0 = ax === 'x' ? rect.y : rect.x;
    const p1 = ax === 'x' ? rect.y + rect.h : rect.x + rect.w;
    let shift = gap;
    for (let i = 0; i < all.length; i++) {
      const o = all[i];
      if (o === rect || o === mover) continue;
      const o0 = ax === 'x' ? o.y : o.x;
      const o1 = ax === 'x' ? o.y + o.h : o.x + o.w;
      if (Math.min(p1, o1) - Math.max(p0, o0) <= 0.5) continue;   // 另一轴没重叠，挡不住
      const ol = ax === 'x' ? o.x : o.y;
      const os = ax === 'x' ? o.w : o.h;
      if (dir > 0) {
        if (ol + os <= rl + 0.4) continue;
        shift = Math.min(shift, Math.max(0, ol - (rl + rs)));
      } else {
        if (ol >= rl + rs - 0.4) continue;
        shift = Math.min(shift, Math.max(0, rl - (ol + os)));
      }
    }
    if (!(shift > 0.4)) continue;
    if (ax === 'x') rect.x = Math.max(0, Math.min(W - rect.w, rect.x + dir * shift));
    else rect.y = Math.max(0, Math.min(H - rect.h, rect.y + dir * shift));
    moved += shift;
  }
  return moved;
}
function wallPullSolve(snap, moverVid, moverRect, W, H) {
  const rects = new Map();
  snap.forEach((r, vid) => rects.set(vid, { x: r.x, y: r.y, w: r.w, h: r.h }));
  const mover = { x: moverRect.x, y: moverRect.y, w: moverRect.w, h: moverRect.h };
  rects.set(moverVid, mover);
  const anchor = { x: mover.x + mover.w / 2, y: mover.y + mover.h / 2 };
  const others = [...rects.keys()].filter((k) => k !== moverVid);
  const all = others.map((k) => rects.get(k)).concat([mover]);
  const distTo = (r) => Math.hypot((r.x + r.w / 2) - anchor.x, (r.y + r.h / 2) - anchor.y);
  for (let it = 0; it < 120; it++) {
    let moved = 0;
    others.sort((a, b) => distTo(rects.get(a)) - distTo(rects.get(b)));
    for (let i = 0; i < others.length; i++) moved += wallPullOne(rects.get(others[i]), mover, all, W, H);
    if (moved < 0.3) break;
  }
  return rects;
}

/* ── 「磁吸」求解：移动方向上的播放框沿移动方向挤开；其它方向的自动吸附靠拢 ── */
// 把 target 沿着移动方向（ux,uy 的主轴）从 other 上推开；顶到舞台边推不动就沿另一条轴让开
function wallPushAlong(target, other, W, H, ux, uy) {
  const o0 = wallOv(target, other);
  if (!(o0.ox > 0.4 && o0.oy > 0.4)) return 0;
  const x0 = target.x, y0 = target.y;
  if (Math.abs(ux) >= Math.abs(uy)) {
    const dir = ux >= 0 ? 1 : -1;
    target.x = Math.max(0, Math.min(W - target.w, target.x + dir * (o0.ox + 0.8)));
    const o = wallOv(target, other);
    if (o.ox > 0.4 && o.oy > 0.4) {
      let dy = Math.sign((target.y + target.h / 2) - (other.y + other.h / 2));
      if (!dy) dy = uy >= 0 ? 1 : -1;
      target.y = Math.max(0, Math.min(H - target.h, target.y + dy * (o.oy + 0.8)));
    }
  } else {
    const dir = uy >= 0 ? 1 : -1;
    target.y = Math.max(0, Math.min(H - target.h, target.y + dir * (o0.oy + 0.8)));
    const o = wallOv(target, other);
    if (o.ox > 0.4 && o.oy > 0.4) {
      let dx = Math.sign((target.x + target.w / 2) - (other.x + other.w / 2));
      if (!dx) dx = ux >= 0 ? 1 : -1;
      target.x = Math.max(0, Math.min(W - target.w, target.x + dx * (o.ox + 0.8)));
    }
  }
  return Math.abs(target.x - x0) + Math.abs(target.y - y0);
}
// dir = 移动框中心的位移（相对起手位置）；没有方向（原地滚轮放大）时退化成四周都挤开
function wallMagnetSolve(snap, moverVid, moverRect, W, H, dir) {
  const rects = new Map();
  snap.forEach((r, vid) => rects.set(vid, { x: r.x, y: r.y, w: r.w, h: r.h }));
  const mover = { x: moverRect.x, y: moverRect.y, w: moverRect.w, h: moverRect.h };
  rects.set(moverVid, mover);
  const anchor = { x: mover.x + mover.w / 2, y: mover.y + mover.h / 2 };
  const others = [...rects.keys()].filter((k) => k !== moverVid);
  let ux = Number(dir && dir.x) || 0, uy = Number(dir && dir.y) || 0;
  const len = Math.hypot(ux, uy);
  if (len > 0.5) { ux /= len; uy /= len; }
  const distTo = (r) => Math.hypot((r.x + r.w / 2) - anchor.x, (r.y + r.h / 2) - anchor.y);
  // 在移动方向「前方」的（中心投影在移动方向正侧）：挤开；其余方向：吸附
  const aheadOf = (r) => len <= 0.5
    || (((r.x + r.w / 2) - anchor.x) * ux + ((r.y + r.h / 2) - anchor.y) * uy) > 0.5;
  for (let it = 0; it < 120; it++) {
    let moved = 0;
    others.sort((a, b) => distTo(rects.get(a)) - distTo(rects.get(b)));
    for (let i = 0; i < others.length; i++) {
      const A = rects.get(others[i]);
      if (!aheadOf(A)) continue;
      moved += len > 0.5 ? wallPushAlong(A, mover, W, H, ux, uy) : wallPushOne(A, mover, anchor, W, H);
    }
    for (let i = 0; i < others.length; i++) {
      const A = rects.get(others[i]);
      if (!aheadOf(A)) continue;
      for (let j = 0; j < others.length; j++) {
        if (i === j) continue;
        const B = rects.get(others[j]);
        if (!aheadOf(B)) continue;
        const o = wallOv(A, B);
        if (!(o.ox > 0.4 && o.oy > 0.4)) continue;
        const aFar = distTo(A) >= distTo(B);
        moved += len > 0.5 ? wallPushAlong(aFar ? A : B, aFar ? B : A, W, H, ux, uy)
          : wallPushOne(aFar ? A : B, aFar ? B : A, anchor, W, H);
      }
    }
    const all = others.map((k) => rects.get(k)).concat([mover]);
    for (let i = 0; i < others.length; i++) {
      const B = rects.get(others[i]);
      if (aheadOf(B)) continue;
      moved += wallPullOne(B, mover, all, W, H);
    }
    if (moved < 0.3) break;
  }
  return rects;
}

/* ── 「挤开」模式（真·插入）：拖动框移到其它视频的交界线附近时，自动在交界线上挤开一小条缝（预览）；
   松手时真正把这条缝撑开——把拖着的视频插进去，整组按行重新铺满舞台（框=视频比例、不裁剪），并把结果存为自定义排列 ── */
const WALL_SQUEEZE_SNAP = 46;       // 拖动框中心离交界线多近（px）时自动挤开缝隙
const WALL_SQUEEZE_GAP = 14;        // 预览缝隙宽度（px）
let WALL_GAP_EL = null;
function wallGapEl() {
  if (WALL_GAP_EL && WALL_GAP_EL.parentNode === el.wallStage) return WALL_GAP_EL;
  WALL_GAP_EL = document.createElement('div');
  WALL_GAP_EL.className = 'wgap';
  WALL_GAP_EL.hidden = true;
  if (el.wallStage) el.wallStage.appendChild(WALL_GAP_EL);
  return WALL_GAP_EL;
}
function wallGapHide() {
  if (WALL_GAP_EL) WALL_GAP_EL.hidden = true;
}
// 找离拖动框中心最近的一条「其它视频之间的交界线」（竖交界线优先：同一行左右相邻；横交界线：同一列上下相邻）
function wallSqueezeFind(snap, moverVid, r, W, H) {
  const cells = [];
  snap.forEach((q, id) => { if (id !== moverVid) cells.push({ id, x: q.x, y: q.y, w: q.w, h: q.h }); });
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  let best = null;
  const consider = (g, dx, dy) => {
    const dist = Math.hypot(dx, dy);
    if (dist > WALL_SQUEEZE_SNAP) return;
    if (!best || dist < best.dist - 0.01) { g.dist = dist; best = g; }
  };
  for (let i = 0; i < cells.length; i++) {
    for (let j = 0; j < cells.length; j++) {
      if (i === j) continue;
      const a = cells[i], b = cells[j];
      const gap = b.x - (a.x + a.w);
      if (gap < -1.5 || gap > 6) continue;
      if (Math.abs(a.y - b.y) > 2.5 || Math.abs(a.h - b.h) > 2.5) continue;
      const bx = (a.x + a.w + b.x) / 2;
      const y0 = Math.min(a.y, b.y), y1 = Math.max(a.y + a.h, b.y + b.h);
      const dy = cy < y0 ? y0 - cy : (cy > y1 ? cy - y1 : 0);
      consider({ kind: 'v', x: bx, y: y0, len: y1 - y0, a: a.id, b: b.id }, Math.abs(cx - bx), dy);
    }
  }
  for (let i = 0; i < cells.length; i++) {
    for (let j = 0; j < cells.length; j++) {
      if (i === j) continue;
      const a = cells[i], b = cells[j];
      const gap = b.y - (a.y + a.h);
      if (gap < -1.5 || gap > 6) continue;
      if (Math.abs(a.x - b.x) > 2.5 || Math.abs(a.w - b.w) > 2.5) continue;
      const by = (a.y + a.h + b.y) / 2;
      const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x + a.w, b.x + b.w);
      const dx = cx < x0 ? x0 - cx : (cx > x1 ? cx - x1 : 0);
      consider({ kind: 'h', y: by, x: x0, len: x1 - x0, a: a.id, b: b.id }, dx, Math.abs(cy - by));
    }
  }
  return best;
}
// 拖动中：在最近的交界线上显示/隐藏「小缝隙」预览
function wallSqueezeHover(pd, moverRect, W, H) {
  const g = wallSqueezeFind(pd.snap, pd.vid, moverRect, W, H);
  pd.gap = g;
  const ge = wallGapEl();
  if (!g) { ge.hidden = true; return; }
  if (g.kind === 'v') {
    ge.dataset.kind = 'v';
    ge.style.left = (g.x - WALL_SQUEEZE_GAP / 2).toFixed(1) + 'px';
    ge.style.top = g.y.toFixed(1) + 'px';
    ge.style.width = WALL_SQUEEZE_GAP + 'px';
    ge.style.height = g.len.toFixed(1) + 'px';
  } else {
    ge.dataset.kind = 'h';
    ge.style.left = g.x.toFixed(1) + 'px';
    ge.style.top = (g.y - WALL_SQUEEZE_GAP / 2).toFixed(1) + 'px';
    ge.style.width = g.len.toFixed(1) + 'px';
    ge.style.height = WALL_SQUEEZE_GAP + 'px';
  }
  ge.hidden = false;
}
// 松手：真正撑开缝隙，把拖着的视频插到交界线位置，整组按行重新铺满舞台
function wallSqueezeDrop(snap, moverVid, g, W, H) {
  const others = [];
  snap.forEach((q, id) => { if (id !== moverVid) others.push({ id, x: q.x, y: q.y, w: q.w, h: q.h }); });
  others.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  others.forEach((c) => {
    const row = rows.find((rw) => Math.abs(rw.y - c.y) <= 3 && Math.abs(rw.h - c.h) <= 3);
    if (row) row.cells.push(c);
    else rows.push({ y: c.y, h: c.h, cells: [c] });
  });
  rows.forEach((rw) => rw.cells.sort((a, b) => a.x - b.x));
  rows.sort((a, b) => a.y - b.y);
  const rowOf = (id) => rows.findIndex((rw) => rw.cells.some((c) => c.id === id));
  if (g.kind === 'v') {
    let ri = rowOf(g.a);
    if (ri < 0) ri = rowOf(g.b);
    if (ri < 0) return false;
    const cells = rows[ri].cells;
    const ia = cells.findIndex((c) => c.id === g.a);
    const ib = cells.findIndex((c) => c.id === g.b);
    let pos = ia >= 0 ? ia + 1 : (ib >= 0 ? ib : cells.length);
    if (ia >= 0 && ib >= 0) pos = Math.min(ia, ib) + 1;       // 夹在 a 与 b 中间
    cells.splice(Math.max(0, Math.min(cells.length, pos)), 0, { id: moverVid });
  } else {
    let ri = rowOf(g.a);                                        // a 在上一行、b 在下一行 → 在两行之间新起一行
    if (ri < 0) ri = rowOf(g.b) - 1;
    if (ri < 0) return false;
    rows.splice(Math.min(rows.length, ri + 1), 0, { cells: [{ id: moverVid }] });
  }
  const flat = [];
  const rowIdx = rows.map((rw) => rw.cells.map((c) => { flat.push(c.id); return flat.length - 1; }));
  const ars = flat.map((id) => wallArOf(id));
  const placed = wallPlaceRows(rowIdx, ars, W, H).rects;
  const byVid = new Map();
  $$('.wcell[data-vid]', el.wallStage).forEach((c) => byVid.set(c.dataset.vid, c));
  flat.forEach((id, i) => {
    const c = byVid.get(id);
    const rr = placed[i] || { x: 0, y: 0, w: 0, h: 0 };
    if (c) wallSetRect(c, rr);
  });
  return true;
}

// 求解并写回 DOM（只动「其它」框；mover 框已经由调用方摆好了）
function wallApplyPush(snap, moverVid, moverRect, W, H, dir) {
  if (WALL_MODE === 'off' || WALL_MODE === 'swap' || WALL_MODE === 'squeeze') return;
  const rects = WALL_MODE === 'pull'
    ? wallPullSolve(snap, moverVid, moverRect, W, H)
    : (WALL_MODE === 'magnet'
      ? wallMagnetSolve(snap, moverVid, moverRect, W, H, dir)
      : wallPushSolve(snap, moverVid, moverRect, W, H));
  const byVid = new Map();
  $$('.wcell[data-vid]', el.wallStage).forEach((c) => byVid.set(c.dataset.vid, c));
  rects.forEach((r, vid) => {
    if (vid === moverVid) return;
    const c = byVid.get(vid);
    if (c) wallSetRect(c, r);
  });
}

// ── 图文作品的播放框轮播器：接口伪装成 <video>（paused / muted / volume / play / pause / currentTime / ...）──
// root 里要有 .<pre>img / .<pre>seg / .<pre>bgm 三个元素：大屏格子传 'w'（.wimg/.wseg/.wbgm），列表悬浮预览传 'ha'
function makeAlbumPlayer(cell, vid, album, pre) {
  pre = pre || 'w';
  const enc = encodeURIComponent(vid);
  const files = (album.files || []).map((x, i) => ({ k: x.k === 'video' ? 'video' : 'img', url: '/media/' + enc + '?n=' + i }));
  const img = cell.querySelector('.' + pre + 'img');
  const seg = cell.querySelector('.' + pre + 'seg');
  const aud = cell.querySelector('.' + pre + 'bgm');
  const hasBgm = !!album.bgm;
  const IMG_MS = 3000, DEF_MS = 3000;
  const durMs = files.map((f) => (f.k === 'video' ? 0 : IMG_MS));
  let idx = 0, elapsed = 0, paused = true, muted = true, volume = 0.7;
  let timer = 0, last = 0, arW = 0, arH = 0;
  const evH = {};
  const emit = (t) => { (evH[t] || []).slice().forEach((fn) => { try { fn(); } catch (e) {} }); };
  if (hasBgm) { aud.src = '/media/' + enc + '?n=bgm'; aud.loop = true; aud.muted = true; aud.volume = volume; }
  const slot = (i) => (durMs[i] > 0 ? durMs[i] : (files[i].k === 'video' ? DEF_MS : IMG_MS));
  function totalMs() {
    let t = 0;
    for (let i = 0; i < files.length; i++) t += slot(i);
    return Math.max(1000, t);
  }
  function indexAt(ms) {
    let acc = 0;
    for (let i = 0; i < files.length; i++) {
      const d = slot(i);
      if (ms < acc + d) return i;
      acc += d;
    }
    return files.length - 1;
  }
  const segMuted = () => muted || hasBgm;      // 有背景音乐时，图文里的视频段一律静音（跟播放页一致）
  function show(k, autoplay) {
    if (!files.length) return;
    idx = Math.max(0, Math.min(files.length - 1, k));
    const f = files[idx];
    if (f.k === 'video') {
      img.hidden = true;
      seg.hidden = false;
      if (seg.getAttribute('data-src') !== f.url) {
        seg.setAttribute('data-src', f.url);
        seg.src = f.url;
        try { seg.load(); } catch (e) {}
      }
      seg.muted = segMuted();
      seg.volume = volume;
      if (autoplay && !paused) seg.play().catch(() => {});
      else { try { seg.pause(); } catch (e) {} }
    } else {
      try { seg.pause(); } catch (e) {}
      seg.hidden = true;
      img.hidden = false;
      if (img.getAttribute('src') !== f.url) img.src = f.url;
    }
  }
  function startTimer() { if (!timer) { last = performance.now(); timer = setInterval(tick, 80); } }
  function stopTimer() { if (timer) { clearInterval(timer); timer = 0; } }
  function tick() {
    if (paused) { last = performance.now(); return; }
    const now = performance.now();
    const dt = Math.min(500, now - last);
    last = now;
    const total = totalMs();
    elapsed += dt;
    if (elapsed >= total) elapsed -= total;
    const k = indexAt(elapsed);
    if (k !== idx) show(k, true);
    emit('timeupdate');
  }
  img.addEventListener('load', () => {
    if (img.hidden) return;
    if (img.naturalWidth > 0) { arW = img.naturalWidth; arH = img.naturalHeight; }
    emit('loadedmetadata');
  });
  seg.addEventListener('loadedmetadata', () => {
    if (seg.duration && isFinite(seg.duration) && files[idx] && files[idx].k === 'video') {
      durMs[idx] = Math.max(200, seg.duration * 1000);
    }
    if (seg.videoWidth > 0) { arW = seg.videoWidth; arH = seg.videoHeight; }
    emit('loadedmetadata');
    emit('timeupdate');
  });
  seg.addEventListener('timeupdate', () => { if (!seg.hidden) emit('timeupdate'); });
  seg.addEventListener('error', () => emit('error'));
  const api = {
    album: true,
    addEventListener(t, fn) { (evH[t] = evH[t] || []).push(fn); },
    play() {
      if (!paused) return Promise.resolve();
      paused = false;
      emit('play');
      if (hasBgm) { aud.muted = muted; aud.volume = volume; aud.play().catch(() => {}); }
      if (files[idx] && files[idx].k === 'video') { seg.muted = segMuted(); seg.volume = volume; seg.play().catch(() => {}); }
      startTimer();
      return Promise.resolve();
    },
    pause() {
      if (paused) return;
      paused = true;
      stopTimer();
      try { aud.pause(); } catch (e) {}
      try { seg.pause(); } catch (e) {}
      emit('pause');
    },
    get paused() { return paused; },
    get muted() { return muted; },
    set muted(v) {
      muted = !!v;
      aud.muted = muted;
      seg.muted = segMuted();
      if (!muted && !paused) {
        if (hasBgm) aud.play().catch(() => {});
        if (files[idx] && files[idx].k === 'video') seg.play().catch(() => {});
      }
    },
    get volume() { return volume; },
    set volume(v) {
      volume = Math.max(0, Math.min(1, Number(v) || 0));
      aud.volume = volume;
      seg.volume = volume;
    },
    get duration() { return totalMs() / 1000; },
    get currentTime() { return elapsed / 1000; },
    set currentTime(t) {
      elapsed = Math.max(0, Math.min(totalMs(), (Number(t) || 0) * 1000));
      const k = indexAt(elapsed);
      if (k !== idx) show(k, !paused);
      emit('timeupdate');
    },
    get videoWidth() { return arW || img.naturalWidth || seg.videoWidth || 0; },
    get videoHeight() { return arH || img.naturalHeight || seg.videoHeight || 0; },
    destroy() {
      paused = true;
      stopTimer();
      try { aud.pause(); } catch (e) {}
      try { seg.pause(); } catch (e) {}
      try { aud.removeAttribute('src'); aud.load(); } catch (e) {}
      try { seg.removeAttribute('src'); seg.load(); } catch (e) {}
      try { img.removeAttribute('src'); } catch (e) {}
    },
  };
  api._al = { files, slot, indexAt, total: totalMs };   // 进度条悬浮小图用：按比例取第几段 / 段内时间
  show(0, false);
  return api;
}

function wallMemTip(p) {
  if (!WALL_MEM_SIZE || !p || (p.layout || 'auto') === 'custom') return '';
  const sizes = p.sizes || {};
  const n = (p.vids || []).filter((v) => Number((sizes[v] || {}).w) > 0.02).length;
  return n ? ` · 记住大小 ${n}` : '';
}
function wallFeatTip(p) {
  const n = ((p && p.feats) || []).length;
  return n ? ` · 精选 ${n}` : '';
}
function wallUpdateTip() {
  const p = wallCurPanel();
  if (!el.wallTip || !p) return;
  const stage = el.wallStage;
  const W = stage ? stage.clientWidth : 0, H = stage ? stage.clientHeight : 0;
  // 画面占用 = 所有播放框矩形并集面积 / 舞台面积（重叠的那块只算一次）
  const rects = [];
  if (stage) $$('.wcell[data-vid]', stage).forEach((c) => {
    rects.push({
      x: parseFloat(c.style.left) || 0, y: parseFloat(c.style.top) || 0,
      w: parseFloat(c.style.width) || 0, h: parseFloat(c.style.height) || 0,
    });
  });
  const cover = (W > 0 && H > 0) ? Math.min(1, wallUnionArea(rects) / (W * H)) : 0;
  const layBase = wallLayBase(p.layout || 'auto');
  let layName;
  if (layBase === 'auto') {
    const layStr = p.layout || 'auto';
    const rcA = wallLayRc(layStr);
    const g = rcA ? wallLayGridName('auto', rcA, wallLayVi(layStr)) : '';
    layName = '自动排列' + (g ? ' · ' + g : '');
  } else if (layBase === 'custom') layName = '自定义排列';
  else {
    const lb = (WALL_LAYS.find((x) => x[0] === layBase) || ['', ''])[1];
    const g = wallLayGridName(layBase, wallLayRc(p.layout));
    layName = '固定' + lb + (g ? ' · ' + g : '');
  }
  el.wallTip.textContent = `${WALL_INFO.shown} 个视频 · ${layName} · 画面占 ${Math.round(cover * 100)}%` +
    (WALL_INFO.missing ? ` · ${WALL_INFO.missing} 个不在本地库` : '') +
    (WALL_INFO.hidden ? ` · 另 ${WALL_INFO.hidden} 个在右上角卡牌库` : '') +
    wallFeatTip(p) + wallMemTip(p);
}

// 一个播放框的 geo（归一化位置 x / y / 宽占比 w + 宽高比 ar）→ 舞台像素矩形（限制在舞台内、比例不裁剪）
function wallGeoRect(g, vid, ar, W, H) {
  const known = Number(WALL_AR[vid]);
  const gar = Number(g.ar);
  // fix：交换模式锁定的框比例（交换后框大小也不变，以存下来的 ar 为准）；
  // 否则已经知道真实宽高比时优先用真实的（刚放进面板还不知道比例的，等元数据到了会自动校正）
  const useAr = (g.fix && gar > 0.1 && gar < 10) ? gar
    : ((known > 0.1 && known < 10) ? known : ((gar > 0.1 && gar < 10) ? gar : ar));
  let w = Math.max(40, Math.min(W, Number(g.w) * W));
  let h = w / useAr;
  if (h > H) { h = H; w = h * useAr; }
  const x = Math.max(0, Math.min(Math.max(0, W - w), Number(g.x) * W));
  const y = Math.max(0, Math.min(Math.max(0, H - h), Number(g.y) * H));
  return { x, y, w, h };
}

// 按当前排列档位给舞台里已有的格子摆位置（只改 style，不重建 DOM、不打断播放）
function wallApplyLayout() {
  if (S.mode !== 'wall' || S.page !== 'wall' || WALL_BUSY) return;
  const stage = el.wallStage;
  if (!stage || stage.hidden) return;
  const W = stage.clientWidth, H = stage.clientHeight;
  if (W < 20 || H < 20) return;
  const p = wallCurPanel();
  if (!p) return;
  const cells = $$('.wcell[data-vid]', stage);
  if (!cells.length) { wallUpdateTip(); return; }
  const geo = p.geo || {};
  const entries = cells.map((cell) => ({
    cell, vid: cell.dataset.vid, ar: wallArOf(cell.dataset.vid),
    promoted: cell.dataset.geo === '1',
  }));
  const lay = p.layout || 'auto';
  const layBase = wallLayBase(lay);
  const rects = new Array(entries.length);
  if (layBase === 'custom' && geo) {
    let ok = entries.length > 0;
    const rr = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i], g = geo[e.vid];
      if (!g || typeof g !== 'object') { ok = false; break; }
      rr.push(wallGeoRect(g, e.vid, e.ar, W, H));
    }
    if (ok) rr.forEach((r, i) => { rects[i] = r; });
  }
  if (!rects[0]) {
    if (WALL_CAP[layBase] && geo) {
      // 固定档位：前 N 个按档位均分；「从卡牌库拖进黑背景空位」的格子带 geo，单独按放下的位置摆
      const baseIdx = [], promIdx = [];
      entries.forEach((e, i) => { (e.promoted ? promIdx : baseIdx).push(i); });
      if (baseIdx.length) {
        const br = wallRuleRects(baseIdx.map((i) => entries[i]), lay, W, H);
        baseIdx.forEach((i, k) => { rects[i] = br[k] || { x: 0, y: 0, w: 0, h: 0 }; });
      }
      promIdx.forEach((i) => {
        const e = entries[i], g = geo[e.vid];
        rects[i] = (g && typeof g === 'object') ? wallGeoRect(g, e.vid, e.ar, W, H) : { x: 0, y: 0, w: 0, h: 0 };
      });
    } else {
      const br = wallRuleRects(entries, lay, W, H);
      entries.forEach((e, i) => { rects[i] = br[i] || { x: 0, y: 0, w: 0, h: 0 }; });
    }
  }
  entries.forEach((e, i) => {
    const r = rects[i] || { x: 0, y: 0, w: 0, h: 0 };
    e.cell.style.left = r.x.toFixed(2) + 'px';
    e.cell.style.top = r.y.toFixed(2) + 'px';
    e.cell.style.width = Math.max(0, r.w).toFixed(2) + 'px';
    e.cell.style.height = Math.max(0, r.h).toFixed(2) + 'px';
  });
  wallUpdateTip();
}

function wallCurPanel() {
  const ps = (S.wall && S.wall.panels) || [];
  if (!ps.length) return null;
  let p = ps.find((x) => x.id === S.wallSel);
  if (!p) { p = ps[0]; S.wallSel = p.id; }
  return p;
}
function wallSaveSel(id) {
  S.wallSel = Number(id) || 0;
  try { localStorage.setItem('dylib_wall_sel', String(S.wallSel)); } catch (e) {}
}
// 左右方向键切换上一个大屏面板 / 下一个（首尾循环；全屏下同样可用）
function wallStepPanel(dir) {
  const ps = (S.wall && S.wall.panels) || [];
  if (ps.length < 2) return false;
  const cur = wallCurPanel();
  if (!cur) return false;
  let i = ps.findIndex((x) => x.id === cur.id);
  if (i < 0) i = 0;
  const ni = (i + (dir > 0 ? 1 : -1) + ps.length) % ps.length;
  const nx = ps[ni];
  if (!nx || nx.id === cur.id) return false;
  wallSaveSel(nx.id);
  renderWall();
  toast(`面板 ${ni + 1}/${ps.length}：${nx.name || '未命名'}`);
  return true;
}
async function loadWall(refresh) {
  if (S.wall && !refresh) return S.wall;
  const d = await api('/api/wall');
  S.wall = { ok: true, panels: (d && d.panels) || [] };
  return S.wall;
}
async function wallOp(body) {
  const d = await post('/api/wall', body);
  if (d && d.panels) S.wall = { ok: true, panels: d.panels };
  if (!d || d.ok === false) {
    const err = new Error((d && d.error) || '操作失败');
    err.data = d;
    throw err;
  }
  return d;
}
function wallStopAll() {
  clearTimeout(wallWheelSaveTimer); wallWheelSaveTimer = 0;
  WALL_WHEEL_MEMS = {};
  WALL_PLAYERS.forEach((p) => {
    try { p.v.pause(); } catch (e) {}
    if (!p.album) { try { p.v.removeAttribute('src'); p.v.load(); } catch (e) {} }
  });
  WALL_PLAYERS = [];
  WALL_SOUND_VID = '';
  WALL_BUSY = false;
  wallResize = null;
  WALL_LIB_VIDS = [];
  $$('.wlib-ghost').forEach((g) => g.remove());
  if (el.wallStage) el.wallStage.innerHTML = '';
  if (el.wallLib) {
    el.wallLib.hidden = true;
    el.wallLib.innerHTML = '';
    el.wallLib.classList.remove('wide', 'drop-on');
  }
}
function wallRenderTabs() {
  const ps = (S.wall && S.wall.panels) || [];
  const cur = wallCurPanel();
  // 面板 tab 自带「克隆 / 重命名 / 删除」小图标（悬停当前标签或选中时出现），右边单独一个 + 新建
  el.wallTabs.innerHTML = ps.map((p) => {
    const on = cur && p.id === cur.id;
    const nm = esc(p.name || '未命名');
    return `<div class="wall-tab${on ? ' on' : ''}" data-wpid="${p.id}" role="button" tabindex="0" title="切换到「${nm}」">` +
      `<span class="wt-name">${nm}</span><b>${(p.vids || []).length}</b>` +
      `<button type="button" class="wt-act wt-copy" data-wact="copy" data-wpid="${p.id}" title="克隆这个面板（复制一份）"><svg class="i"><use href="#i-copy"/></svg></button>` +
      `<button type="button" class="wt-act wt-edit" data-wact="rename" data-wpid="${p.id}" title="重命名面板"><svg class="i"><use href="#i-edit"/></svg></button>` +
      `<button type="button" class="wt-act wt-del" data-wact="del" data-wpid="${p.id}" title="删除面板（视频文件不受影响）"><svg class="i"><use href="#i-close"/></svg></button>` +
      `</div>`;
  }).join('');
}
function wallRenderLays(p) {
  const curFull = (p && p.layout) || 'auto';
  const curLay = wallLayBase(curFull);
  const one = (k, label) => {
    const cap = WALL_CAP[k] || 0;
    let tip, sub = '';
    if (k === 'auto') {
      const order = wallLayOrder('auto');
      const nameOf = (tk) => {
        if (tk === 'auto') return wallLayGridName('auto', 0, 0);
        const pr = wallLayParse(tk);
        return wallLayGridName('auto', pr.rc, pr.vi || 1);
      };
      const grids = order.map(nameOf).join(' / ');
      const nowRc = k === curLay ? wallLayRc(curFull) : 0;
      const nowG = nowRc ? wallLayGridName('auto', nowRc, wallLayVi(curFull)) : '';
      if (nowG) sub = `<span class="wlv">${wallLayGridShort('auto', nowRc, wallLayVi(curFull))}</span>`;
      if (order.length > 1) {
        tip = (k === curLay && nowG)
          ? `自动排列（当前 ${nowG}）：再点一次在几种接近满屏的自动排法间切换（${grids}）；默认「自动」是最满屏的排法，占一堆空白的排法已去掉`
          : `自动排列（${grids}）：点击自动按每个视频的实际宽高比挑黑边最少的摆法；切到此档后再点一次可切换多种接近满屏的自动排法，默认是最满屏的那一种`;
      } else {
        tip = '自动排列：按每个视频的实际宽高比运算，挑黑边最少的摆法（框=视频比例，不裁剪不补黑边）';
      }
    } else if (k === 'custom') tip = '自定义排列：拖拽移动 / 拖四角改大小 / 滚轮缩放后会自动保存到此档；可把播放框拖进右上角卡牌库隐藏';
    else {
      const defRc = WALL_PRESET_ROWS[k] || 1;
      const order = wallLayOrder(k);
      const grids = order.map((rc) => wallLayGridName(k, rc)).join(' / ');
      const nowRc = k === curLay ? wallLayRc(curFull) : 0;
      const nowG = nowRc ? wallLayGridName(k, nowRc) : '';
      if (nowG && nowRc !== defRc) sub = `<span class="wlv">${wallLayGridShort(k, nowRc)}</span>`;
      if (order.length > 1) {
        tip = (k === curLay)
          ? `固定 ${label}（当前 ${nowG}）：再点一次在同样 ${cap} 格的几种排法间切换（${grids}）；铺不满 20% 画面的排法已去掉；最多显示前 ${cap} 个，多出的收进右上角卡牌库`
          : `固定 ${label}（${grids}）：最多显示前 ${cap} 个；多出的收进右上角卡牌库，切到此档后再点一次可切换排法`;
      } else {
        tip = '固定 ' + label + `（${wallLayGridName(k, defRc)}）：最多显示前 ${k} 个；多出的收进右上角卡牌库，可拖动换入 / 拖出隐藏`;
      }
    }
    const nowGrid = (k === 'auto') ? wallLayGridName('auto', wallLayRc(curFull), wallLayVi(curFull)) : (cap ? wallLayGridName(k, wallLayRc(curFull)) : '');
    return `<button type="button" class="wall-lay${k === curLay ? ' on' : ''}" data-wlay="${k}"${k === curLay && nowGrid ? ` data-grid="${nowGrid}"` : ''} title="${esc(tip)}">${label}${sub}</button>`;
  };
  const head = WALL_LAYS.slice(0, WALL_LAYS_BASE_N);   // 自动 / 自定义 / 单屏（常驻）
  const extra = WALL_LAYS.slice(WALL_LAYS_BASE_N);     // 2/3/4/6/9/12/16/25 全部回到同一行，由游标控制显示到哪
  el.wallLays.innerHTML = head.map(([k, l]) => one(k, l)).join('') +
    `<div class="wall-lay-extra" id="wallLayExtra">${extra.map(([k, l]) => one(k, l)).join('')}</div>` +
    `<button type="button" class="wall-lay-grip" id="wallLayGrip" role="slider" aria-label="多格档位展开游标：往左拖收起，往右拖展开" aria-valuemin="0" title="按住游标左右拖动：往左收起多格档位（最多收到「单屏」后面），往右展开更多"><span class="gl"></span></button>`;
  const exBtns = $$('.wall-lay', document.getElementById('wallLayExtra'));
  WALL_LAY_BTN_W = exBtns.map((b) => b.offsetWidth || 34);
  WALL_LAY_MAX = exBtns.length;
  wallLayApplyShow(WALL_LAY_SHOW < 0 ? WALL_LAY_MAX : WALL_LAY_SHOW, false);
}
// 游标控制行内多格档位显示几个：k=0 只到「单屏」，k=WALL_LAY_MAX 全部展开
function wallLayApplyShow(k, save) {
  if (!(k >= 0)) k = WALL_LAY_MAX;
  k = Math.max(0, Math.min(WALL_LAY_MAX, Math.round(Number(k) || 0)));
  WALL_LAY_SHOW = k;
  const box = document.getElementById('wallLayExtra');
  if (box) $$('.wall-lay', box).forEach((b, i) => b.classList.toggle('off', i >= k));
  const grip = document.getElementById('wallLayGrip');
  if (grip) {
    grip.dataset.k = String(k);
    grip.setAttribute('aria-valuenow', String(k));
    grip.setAttribute('aria-valuemax', String(WALL_LAY_MAX));
    grip.title = k >= WALL_LAY_MAX
      ? '多格档位已全部展开：按住游标往左拖可收起（最多收到「单屏」后面），往右拖展开更多'
      : `已展开 ${k}/${WALL_LAY_MAX} 个多格档位：按住游标往右拖展开更多，往左拖收起（最多收到「单屏」后面）`;
  }
  if (save) { try { localStorage.setItem('dylib_wall_lay_show', String(k)); } catch (e) {} }
}
function wallSyncIcons() {
  WALL_PLAYERS.forEach((pl) => {
    pl.play.querySelector('use').setAttribute('href', pl.v.paused ? '#i-play' : '#i-pause');
    const m = pl.v.muted;
    pl.mute.querySelector('use').setAttribute('href', m ? '#i-voloff' : '#i-vol');
    pl.mute.classList.toggle('off', m);
    pl.mute.title = m ? '取消静音（这一格开声，其它格自动静音）' : '静音';
  });
  wallPlayToggleSync();
}
// 「全部播放 / 全部暂停」合并成一个按钮：只要有格子在播就显示「全部暂停」，全暂停了就显示「全部播放」
function wallPlayToggleSync() {
  const btn = el.wallPlayAll;
  if (!btn) return;
  const playing = WALL_PLAYERS.some((pl) => !pl.v.paused);
  btn.querySelector('use').setAttribute('href', playing ? '#i-pause' : '#i-play');
  const sp = btn.querySelector('span');
  if (sp) sp.textContent = playing ? '全部暂停' : '全部播放';
  btn.title = playing ? '所有格子暂停' : '所有格子继续播放';
  btn.dataset.state = playing ? 'playing' : 'paused';
}
// 全屏播放大屏面板：只把 #viewWall 这一页全屏（隐藏浏览器边框、顶栏和侧栏），再点一次退出
function wallFullOn() {
  const fe = document.fullscreenElement;
  return !!(fe && el.viewWall && (fe === el.viewWall || fe.contains(el.viewWall)));
}
function wallFullSync() {
  const b = el.wallFull;
  if (!b) return;
  const on = wallFullOn();
  if (el.viewWall) el.viewWall.classList.toggle('wall-fs', on);
  const sp = b.querySelector('span');
  if (sp) sp.textContent = on ? '退出全屏' : '全屏';
  b.title = on ? '退出全屏（也可按 Esc）' : '全屏播放大屏面板（隐藏浏览器边框和页面其它区域）';
  b.dataset.on = on ? '1' : '0';
}
async function wallToggleFull() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      const target = el.viewWall || document.documentElement;
      if (target.requestFullscreen) {
        await target.requestFullscreen();
        toast('全屏只显示视频，按 Esc 退出', 2400);
      } else toast('当前浏览器不支持全屏');
    }
  } catch (err) {
    toast('全屏切换失败：' + String(err.message || err));
  }
  wallFullSync();
}
// 只切这一格的声音，不再一开声就把别的格子静音 —— 支持多个格子同时出声；
// 手动点小喇叭会 pinned（鼠标移出后仍保留声音），悬浮出声只是临时开这一格、移出就静音
function wallSetOneSound(pl, on) {
  const v = pl.v;
  v.muted = !on;
  if (on) {
    v.volume = Math.min(1, Math.max(0.2, Number(S.volume) || 0.7));
    if (v.paused) v.play().catch(() => {});
  }
}
// ── 起止点（单段 / 多段）──
// 面板 trims[vid]：老数据 {s,e} 是单段；多段是 {s,e,segs:[[s,e],...]}（segs 存全部段，按起点排序）
function trimSegsOf(t, dur) {
  const out = [];
  const add = (a, b) => {
    a = Math.max(0, Number(a) || 0); b = Math.max(0, Number(b) || 0);
    if (dur > 0) { if (a >= dur) return; b = Math.min(b, dur); }
    if (b > a + 0.05) out.push([a, b]);
  };
  if (t && Array.isArray(t.segs) && t.segs.length) {
    t.segs.forEach((x) => {
      if (Array.isArray(x)) add(x[0], x[1]);
      else if (x && typeof x === 'object') add(x.s, x.e);
    });
    if (out.length) { out.sort((p, q) => p[0] - q[0]); return out; }
  }
  if (t) add(t.s, t.e);
  return out;
}
// 播到 t 时该跳到哪：null = 正常播；否则返回目标秒（到终点跳下一段起点 / 最后一段播完回到第一段）
function trimJumpTarget(segs, t) {
  const n = segs ? segs.length : 0;
  if (!n) return null;
  for (let i = 0; i < n; i++) {
    const s = segs[i][0], e = segs[i][1];
    if (t >= s - 0.25 && t < e - 0.02) return null;
    if (t >= e - 0.02 && t <= e + 0.25) return segs[(i + 1) % n][0];
  }
  for (let i = 0; i < n; i++) if (t < segs[i][0]) return segs[i][0];
  return segs[0][0];
}
// 外部定位（点进度条 / 初始起播）：段内留在原地，缝里夹到下一段起点，超过最后一段停在末尾
function trimClampTime(segs, t) {
  const n = segs ? segs.length : 0;
  if (!n) return t;
  for (let i = 0; i < n; i++) if (t >= segs[i][0] && t <= segs[i][1]) return t;
  if (t < segs[0][0]) return segs[0][0];
  for (let i = 0; i < n - 1; i++) if (t > segs[i][1] && t < segs[i + 1][0]) return segs[i + 1][0];
  return segs[n - 1][1];
}
// t 落在第几段（缝里算下一段，尾后算最后一段；两段首尾相接时算后一段）
function trimHitIndex(segs, t) {
  const n = segs ? segs.length : 0;
  if (!n) return 0;
  for (let i = n - 1; i >= 0; i--) if (t >= segs[i][0] - 0.001 && t <= segs[i][1] + 0.001) return i;
  for (let i = 0; i < n; i++) if (t < segs[i][0]) return i;
  return n - 1;
}
// 某个播放框当前生效的播放起止点（面板 trims 里没设 = 整段；has=true 时按段循环）
function wallTrimState(v, vid) {
  const p = wallCurPanel();
  const t = (p && p.trims && p.trims[vid]) || null;
  const dur = (v && v.duration && isFinite(v.duration)) ? v.duration : 0;
  const segs = trimSegsOf(t, dur);
  const has = segs.length > 0;
  return { segs, s: has ? segs[0][0] : 0, e: has ? segs[0][1] : dur, dur, has };
}
// 大屏格子里的起止点 UI：每段一条金色区间（第一段用 .wsel，其余 .wsel-x），两枚游标改当前选中的那段
function wallPaintTrimUI(pl, segs, dur, has, idx) {
  if (!pl) return;
  const view = (segs && segs.length) ? segs : (dur > 0 ? [[0, dur]] : []);
  idx = Math.max(0, Math.min(Math.max(0, view.length - 1), idx | 0));
  const track = pl.cell ? pl.cell.querySelector('.wtrack') : null;
  const bars = [];
  if (pl.trimSel) bars.push(pl.trimSel);
  if (track) {
    track.querySelectorAll('.wsel-x').forEach((n) => bars.push(n));
    while (bars.length < view.length) {
      const x = document.createElement('i');
      x.className = 'wsel wsel-x';
      const a0 = track.querySelector('.wta');
      if (a0) track.insertBefore(x, a0); else track.appendChild(x);
      bars.push(x);
    }
  }
  bars.forEach((b, i) => {
    if (i >= view.length) { b.style.display = 'none'; return; }
    b.style.display = '';
    const a = dur > 0 ? Math.max(0, Math.min(1, view[i][0] / dur)) : 0;
    const c = dur > 0 ? Math.max(0, Math.min(1, view[i][1] / dur)) : 1;
    b.style.left = (Math.min(a, c) * 100).toFixed(2) + '%';
    b.style.width = (Math.abs(c - a) * 100).toFixed(2) + '%';
    b.classList.toggle('on', i === idx && view.length > 1);
  });
  const act = view[idx] || [0, dur];
  const a = dur > 0 ? Math.max(0, Math.min(1, act[0] / dur)) : 0;
  const c = dur > 0 ? Math.max(0, Math.min(1, act[1] / dur)) : 1;
  if (pl.trimA) pl.trimA.style.left = (a * 100).toFixed(2) + '%';
  if (pl.trimB) pl.trimB.style.left = (c * 100).toFixed(2) + '%';
  if (pl.cell) {
    pl.cell.classList.toggle('wtrimmed', !!has);
    const meta = pl.cell.querySelector('.wmeta');
    if (meta) {
      let tag = meta.querySelector('.wtag-multi');
      if (has && view.length > 1) {
        if (!tag) {
          tag = document.createElement('span');
          tag.className = 'wtag wtag-multi';
          const author = meta.querySelector('.w-author');
          if (author) meta.insertBefore(tag, author); else meta.appendChild(tag);
        }
        tag.textContent = '多段 ×' + view.length;
      } else if (tag) tag.remove();
    }
  }
}

// 图文作品的封面地址（卡牌库卡片 / 缩略图用）
function wallItemCover(it, vid) {
  const al = it && it.album;
  if (al && (al.files || []).length) {
    const f0 = al.files[0];
    if (f0 && f0.k !== 'video') return '/media/' + encodeURIComponent(vid) + '?n=0';
  }
  return '/thumb/' + encodeURIComponent(vid);
}

function wallCellHTML(vid, it, promoted) {
  const isAlbum = !!(it.album && (it.album.files || []).length);
  const p0 = wallCurPanel();
  const feat = !!((p0 && p0.feats) || []).some((x) => String(x) === String(vid));
  const media = isAlbum
    ? `<img class="wimg" alt="" draggable="false" /><video class="wseg" playsinline muted loop preload="auto" hidden></video><audio class="wbgm" preload="auto" loop></audio>`
    : `<video playsinline muted loop preload="auto" draggable="false" src="/media/${encodeURIComponent(vid)}"></video>`;
  return `<div class="wcell${isAlbum ? ' walbum-cell' : ''}${promoted ? ' wpromoted' : ''}" data-vid="${esc(vid)}"${isAlbum ? ' data-album="1"' : ''}${promoted ? ' data-geo="1"' : ''} title="点击全屏播放 · 拖动移动（拖到边框继续拖会缩小）· 拖四角改大小 · 滚轮缩放单格（全屏下 Ctrl+滚轮）· 黑背景区滚轮切换面板">
    ${media}
    <div class="wmeta">${(it && it._seg != null) ? '<span class="wtag">图文视频段</span>' : ''}${(it && it._clip != null) ? '<span class="wtag">片段</span>' : ''}<span class="w-author">@${esc(showName(it))}</span><span class="w-title">${esc(titleOf(it))}</span></div>
    <div class="wctl">
      <button type="button" class="wbtn wplay" title="暂停 / 播放"><svg class="i"><use href="#i-pause"/></svg></button>
      <span class="wtime">0:00</span>
      <div class="wtrack"><i class="wsel"></i><i class="wfill"></i><i class="wtrim wta" title="起点游标：按住左右拖，设置播放起点（播到终点回到起点循环）"></i><i class="wtrim wtb" title="终点游标：按住左右拖，设置播放终点"></i></div>
      <span class="wdur">0:00</span>
      <button type="button" class="wbtn wmute off" title="取消静音"><svg class="i"><use href="#i-voloff"/></svg></button>
      <label class="wfeat${feat ? ' on' : ''}" title="勾选为精选：点击排列时优先把更大的播放框让给精选视频"><input type="checkbox"${feat ? ' checked' : ''}><span>精选</span></label>
      <button type="button" class="wbtn wclose" title="从这个面板移除"><svg class="i"><use href="#i-close"/></svg></button>
    </div>
    <div class="wrs wrs-nw" data-wrs="nw" title="拖动改大小（保持视频比例）"></div>
    <div class="wrs wrs-ne" data-wrs="ne" title="拖动改大小（保持视频比例）"></div>
    <div class="wrs wrs-sw" data-wrs="sw" title="拖动改大小（保持视频比例）"></div>
    <div class="wrs wrs-se" data-wrs="se" title="拖动改大小（保持视频比例）"></div>
  </div>`;
}

// 右上角卡牌库：固定档位放不下的、自定义里拖进库隐藏的视频收在这里（仿植物大战僵尸的卡槽）。
// alwaysShow = 自定义排列时即使库是空的也保留一个可投放的头部（拖播放框进来就能隐藏）
function wallRenderLib(hiddenVids, items, alwaysShow) {
  const lib = el.wallLib;
  if (!lib) return;
  WALL_LIB_VIDS = hiddenVids.slice();
  lib.classList.remove('wide', 'drop-on');
  if (!hiddenVids.length && !alwaysShow) { lib.hidden = true; lib.innerHTML = ''; return; }
  lib.hidden = false;
  const map = new Map();
  (items || []).forEach((x) => map.set(String(x.id), x));
  const cards = hiddenVids.map((vid) => {
    const it = map.get(String(vid));
    if (!it) return '';
    const isSeg = it._seg != null;
    const media = isSeg
      ? `<video src="/media/${encodeURIComponent(vid)}" muted playsinline preload="metadata" draggable="false"></video>`
      : `<img src="${esc(wallItemCover(it, vid))}" alt="" draggable="false" />`;
    return `<div class="wlib-card" data-vid="${esc(vid)}" title="拖到舞台黑背景空位：直接放进面板 · 拖到播放框上：与它互换 · 拖播放框进卡牌库：隐藏">
      ${media}${isSeg ? '<span class="wlib-seg">视频段</span>' : ''}
      <span class="wlib-t"><span class="wlib-a">@${esc(showName(it))}</span><span class="wlib-x">${esc(titleOf(it) || vid)}</span></span>
    </div>`;
  }).join('');
  const emptyMsg = alwaysShow ? '把播放框拖到这里，可暂时收进卡牌库隐藏（拖卡片回舞台放回）' : '剩下的作品不在本地库';
  lib.innerHTML = `<div class="wlib-head"><svg class="i"><use href="#i-cards"/></svg><span>卡牌库</span><b>${hiddenVids.length}</b>` +
    (hiddenVids.length ? `<span class="wlib-backs"><i></i><i></i><i></i></span>` : '') +
    `<em>${hiddenVids.length ? '拖到黑背景空位放进面板 · 拖到框上互换 · 拖框进来隐藏' : '把播放框拖到这里可收进卡牌库隐藏'}</em></div>` +
    `<div class="wlib-cards">${cards || `<div class="ws-empty">${emptyMsg}</div>`}</div>`;
}

// 卡牌库 → 面板：把库里的视频和面板里的某个视频换位置（被换下的自然掉进库尾）
// 交换模式：两个播放框互换视频内容，框的位置 / 大小都不动。
// 正常情况下把当前所有框的矩形按「交换后归属」整理成 geo 传给后端（存成 custom + fix 锁比例），
// 这样无论原档位是自动还是固定，换完视觉上框都不动；只有固定档位有视频藏在卡牌库、DOM 不全时才退回只换顺序。
async function wallSwapVids(a, b) {
  const p = wallCurPanel();
  const st = el.wallStage;
  if (!p || !st) return;
  if (!a || !b || a === b) return;
  const body = { action: 'swap', id: p.id, a, b };
  const W = st.clientWidth, H = st.clientHeight;
  const vids = p.vids || [];
  if (W > 20 && H > 20) {
    const old = {};
    $$('.wcell[data-vid]', st).forEach((c) => {
      const w = parseFloat(c.style.width) || c.offsetWidth;
      const h = parseFloat(c.style.height) || c.offsetHeight;
      if (!(w > 0 && h > 0)) return;
      old[c.dataset.vid] = {
        x: +(Math.max(0, Math.min(1, (parseFloat(c.style.left) || 0) / W))).toFixed(4),
        y: +(Math.max(0, Math.min(1, (parseFloat(c.style.top) || 0) / H))).toFixed(4),
        w: +(Math.max(0.02, Math.min(1, w / W))).toFixed(4),
        ar: +(w / h).toFixed(4),
        fix: 1,
      };
    });
    if (Object.keys(old).length === vids.length) {
      const geo = {};
      vids.forEach((v) => {
        const src = v === a ? b : (v === b ? a : v);
        if (old[src]) geo[v] = old[src];
      });
      body.geo = geo;
    }
  }
  try {
    await wallOp(body);
    if (S.mode === 'wall') renderWall();
    toast('已交换两个播放框的视频（位置不变）');
  } catch (err) { toast(String(err.message || err)); }
}
async function wallLibSwap(fromVid, toVid) {
  const p = wallCurPanel();
  if (!p) return;
  if (wallLayBase(p.layout || 'auto') === 'custom') {
    // 自定义：库里的视频接替这个框的位置和大小，被换下的框收进卡牌库
    try {
      await wallOp({ action: 'unhide', id: p.id, vid: fromVid, target: toVid });
      if (S.mode === 'wall') renderWall();
      toast('已把卡牌库里的作品换进面板（接替它原来的位置大小）');
    } catch (err) { toast(String(err.message || err)); }
    return;
  }
  const vids = (p.vids || []).slice();
  const i = vids.indexOf(fromVid), j = vids.indexOf(toVid);
  if (i < 0 || j < 0 || i === j) return;
  const tmp = vids[i]; vids[i] = vids[j]; vids[j] = tmp;
  try {
    await wallOp({ action: 'reorder', id: p.id, vids });
    if (S.mode === 'wall') renderWall();
    toast('已把卡牌库里的作品换进面板');
  } catch (err) { toast(String(err.message || err)); }
}

// 面板 → 卡牌库：固定档位下把视频挪到列表末尾（超出格数即被收进卡牌库隐藏）；
// 自定义排列下写入 hidden 列表隐藏（保留 vids 顺序与其它框位置）
async function wallLibHide(vid) {
  const p = wallCurPanel();
  if (!p) return;
  if (!WALL_CAP[wallLayBase(p.layout || 'auto')]) {
    try {
      await wallOp({ action: 'hide', id: p.id, vid });
      if (S.mode === 'wall') renderWall();
      toast('已移入卡牌库隐藏（还在面板里，可随时拖回来）');
    } catch (err) { toast(String(err.message || err)); }
    return;
  }
  const vids = (p.vids || []).filter((x) => x !== vid).concat([vid]);
  try {
    await wallOp({ action: 'reorder', id: p.id, vids });
    if (S.mode === 'wall') renderWall();
    toast('已移入卡牌库隐藏（还在面板里，可随时拖回来）');
  } catch (err) { toast(String(err.message || err)); }
}

// 卡牌拖到舞台黑背景空位时，落点播放框的默认矩形（按视频比例，中心在鼠标处，限制在舞台内）
function wallDropRect(vid, px, py) {
  const st = el.wallStage;
  if (!st || st.hidden) return null;
  const W = st.clientWidth, H = st.clientHeight;
  if (!(W > 20 && H > 20)) return null;
  const ar = wallArOf(vid) || 0.5625;
  let h = H * 0.4;
  let w = h * ar;
  const maxW = W * 0.5;
  if (w > maxW) { w = maxW; h = w / ar; }
  const minW = Math.max(70, Math.min(W * 0.12, 120));
  if (w < minW) { w = minW; h = w / ar; }
  if (h > H) { h = H; w = h * ar; }
  const x = Math.max(0, Math.min(W - w, px - w / 2));
  const y = Math.max(0, Math.min(H - h, py - h / 2));
  return { x, y, w, h };
}

// 卡牌库 → 面板黑背景空位：不替换谁，直接把这个作品摆到放下的位置（固定档位下=多一个带 geo 的播放框）
async function wallLibPlace(vid, px, py) {
  const p = wallCurPanel();
  const r = wallDropRect(vid, px, py);
  const st = el.wallStage;
  if (!p || !r || !st) return;
  const W = st.clientWidth, H = st.clientHeight;
  if (!(W > 0 && H > 0)) return;
  const geo = {
    x: +(r.x / W).toFixed(4), y: +(r.y / H).toFixed(4),
    w: +(r.w / W).toFixed(4), ar: +(r.w / r.h).toFixed(4),
  };
  try {
    await wallOp({ action: 'place', id: p.id, vid, geo });
    if (S.mode === 'wall') renderWall();
    toast('已把作品放进面板（落在黑背景空位）');
  } catch (err) { toast(String(err.message || err)); }
}

// 卡牌库里的卡片拖动：pointer 拖出半透明幽灵卡；
//   · 松手在舞台黑背景空位上 → 直接放进面板、摆在这个位置（并显示金色虚线落点框）
//   · 松手在某个播放框上 → 互换（被换下的进卡牌库）
function bindWallLib() {
  const lib = el.wallLib;
  if (!lib) return;
  lib.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const card = e.target.closest('.wlib-card[data-vid]');
    if (!card) return;
    e.preventDefault(); e.stopPropagation();
    const vid = card.dataset.vid;
    const ghost = document.createElement('div');
    ghost.className = 'wlib-ghost';
    const med = card.querySelector('img, video');
    if (med && med.tagName === 'VIDEO') {
      const gv = document.createElement('video');
      gv.src = med.getAttribute('src') || '';
      gv.muted = true; gv.loop = true; gv.autoplay = true; gv.playsInline = true;
      ghost.appendChild(gv);
    } else if (med) {
      const gi = document.createElement('img');
      gi.src = med.getAttribute('src') || '';
      gi.alt = '';
      ghost.appendChild(gi);
    }
    document.body.appendChild(ghost);
    const gv0 = ghost.querySelector('video');
    if (gv0) gv0.play().catch(() => {});
    let over = null;
    let slot = null;
    let alive = true;
    const clearOver = () => { if (over) { over.classList.remove('wlib-over'); over = null; } };
    const clearSlot = () => { if (slot) { slot.remove(); slot = null; } };
    const where = (x, y) => {
      const elAt = document.elementFromPoint(x, y);
      if (!elAt) return { kind: 'none' };
      if (elAt.closest && elAt.closest('.wlib-ghost')) return { kind: 'none' };
      if (elAt.closest && elAt.closest('.wall-lib')) return { kind: 'lib' };
      const cell = elAt.closest ? elAt.closest('.wcell[data-vid]') : null;
      if (cell) return { kind: 'cell', cell };
      const st = el.wallStage;
      if (st && !st.hidden) {
        const sr = st.getBoundingClientRect();
        if (x >= sr.left && x <= sr.right && y >= sr.top && y <= sr.bottom) {
          return { kind: 'stage', lx: x - sr.left, ly: y - sr.top };
        }
      }
      return { kind: 'none' };
    };
    const move = (x, y) => {
      ghost.style.left = x + 'px';
      ghost.style.top = y + 'px';
      const hit = where(x, y);
      if (hit.kind === 'cell') {
        clearSlot();
        if (over !== hit.cell) { clearOver(); over = hit.cell; over.classList.add('wlib-over'); }
        return;
      }
      clearOver();
      if (hit.kind === 'stage') {
        const r = wallDropRect(vid, hit.lx, hit.ly);
        const st = el.wallStage;
        if (r && st) {
          if (!slot || slot.parentNode !== st) {
            clearSlot();
            slot = document.createElement('div');
            slot.className = 'wlib-slot';
            st.appendChild(slot);
          }
          slot.style.left = r.x.toFixed(2) + 'px';
          slot.style.top = r.y.toFixed(2) + 'px';
          slot.style.width = r.w.toFixed(2) + 'px';
          slot.style.height = r.h.toFixed(2) + 'px';
          return;
        }
      }
      clearSlot();
    };
    move(e.clientX, e.clientY);
    const onMove = (ev) => { if (ev.pointerId !== e.pointerId) return; ev.preventDefault(); move(ev.clientX, ev.clientY); };
    const onUp = (ev) => {
      if (!alive || ev.pointerId !== e.pointerId) return;
      alive = false;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      clearOver(); clearSlot();
      ghost.remove();
      if (ev.type !== 'pointerup') return;
      const hit = where(ev.clientX, ev.clientY);
      if (hit.kind === 'cell' && hit.cell.dataset.vid !== vid) {
        WALL_LAST_DRAG = Date.now();
        wallLibSwap(vid, hit.cell.dataset.vid);
      } else if (hit.kind === 'stage') {
        WALL_LAST_DRAG = Date.now();
        wallLibPlace(vid, hit.lx, hit.ly);
      }
    };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}

function bindWallCell(cell) {
  const vid = cell.dataset.vid;
  const album = cell.dataset.album === '1';
  const it = ((wallCurPanel() || {}).items || []).find((x) => String(x.id) === String(vid));
  const v = album
    ? makeAlbumPlayer(cell, vid, (it && it.album) || { files: [] })
    : cell.querySelector('video');
  if (!v) return;
  const pl = {
    vid, cell, v, album,
    trimIdx: 0,            // 多段起止点：当前两枚游标在编辑第几段（点进度条落在哪段 / 拖动哪段）
    hoverSounded: false,   // 这一格当前的声音是「鼠标悬停」带出来的
    pinned: false,         // 用户手动点了小喇叭：离开格子也保留这格有声
    fill: cell.querySelector('.wfill'), time: cell.querySelector('.wtime'),
    dur: cell.querySelector('.wdur'), play: cell.querySelector('.wplay'),
    mute: cell.querySelector('.wmute'),
  };
  pl.trimA = cell.querySelector('.wta'); pl.trimB = cell.querySelector('.wtb'); pl.trimSel = cell.querySelector('.wsel');
  const paintTrim = () => {
    const tr = wallTrimState(v, vid);
    if (pl.trimIdx >= tr.segs.length) pl.trimIdx = 0;
    wallPaintTrimUI(pl, tr.segs, tr.dur, tr.has, pl.trimIdx || 0);
  };
  WALL_PLAYERS.push(pl);
  paintTrim();
  // 最后移动 / 点击的播放框叠在最上面
  cell.addEventListener('pointerdown', () => wallRaise(cell), true);
  const ic = (btn, href) => btn.querySelector('use').setAttribute('href', href);
  v.addEventListener('play', () => ic(pl.play, '#i-pause'));
  v.addEventListener('pause', () => ic(pl.play, '#i-play'));
  v.addEventListener('loadedmetadata', () => {
    if (v.duration && isFinite(v.duration)) pl.dur.textContent = clock(v.duration);
    // 元数据到了：记下真实宽高比，框立刻按新比例重排（框里永远没有黑边/裁剪）；
    // 自动档按钮的 data-grid / 提示也跟着刷新（默认最满屏排法可能随真实比例变化）
    if (v.videoWidth > 0 && v.videoHeight > 0) {
      if (wallSetAr(vid, v.videoWidth / v.videoHeight)) {
        wallRenderLays(wallCurPanel());
        wallApplyLayout();
      }
    }
    paintTrim();
    const tr = wallTrimState(v, vid);
    if (tr.has && v.currentTime) {
      const cur = v.currentTime;
      if (!tr.segs.some((x) => cur >= x[0] - 0.03 && cur <= x[1])) {
        const go = trimClampTime(tr.segs, cur);
        if (Math.abs(go - cur) > 0.03) { try { v.currentTime = go; } catch (err) {} }
      }
    }
  });
  v.addEventListener('timeupdate', () => {
    // 拖游标预览期间：进度条 / 时间由图里游标位置维护（bindTrimHandle 的 onMove 即时更新），
    // 视频此时停在拖动前的位置，不能被它的 currentTime 覆盖回去；也不判旧起止点循环
    if (pl.trimDrag) return;
    if (v.duration && isFinite(v.duration)) {
      // 起止点：播到终点自动回到起点循环；从头重播或跳出去也会拉回起点
      const tr = wallTrimState(v, vid);
      if (tr.has) {
        const jt = trimJumpTarget(tr.segs, v.currentTime);
        if (jt != null && Math.abs(jt - v.currentTime) > 0.004) { try { v.currentTime = jt; } catch (err) {} }
        // 多段：播进另一段时把两枚游标 / 高亮切到当前段（跳段时按目标时间算，避免闪一下旧段）
        if (tr.segs.length > 1) {
          const si = trimHitIndex(tr.segs, jt != null ? jt : v.currentTime);
          if (si !== pl.trimIdx) { pl.trimIdx = si; paintTrim(); }
        }
      }
      pl.fill.style.width = Math.min(100, (v.currentTime / v.duration) * 100) + '%';
      pl.time.textContent = clock(v.currentTime);
      if (!pl.dur.textContent || pl.dur.textContent === '0:00') pl.dur.textContent = clock(v.duration);
    }
  });
  v.addEventListener('error', () => { cell.classList.add('err'); });
  pl.play.onclick = (e) => {
    e.stopPropagation();
    if (v.paused) v.play().catch(() => {}); else v.pause();
    wallSyncIcons();
  };
  pl.mute.onclick = (e) => {
    e.stopPropagation();
    if (v.muted) {
      pl.pinned = true;
      wallSetOneSound(pl, true);
      WALL_SOUND_VID = vid;
    } else {
      pl.pinned = false;
      wallSetOneSound(pl, false);
      if (WALL_SOUND_VID === vid) WALL_SOUND_VID = '';
    }
    wallSyncIcons();
  };
  const track = cell.querySelector('.wtrack');
  let dragSeek = false, wallScrub = null;
  const seekInfo = (e) => {
    const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
    if (!dur) return null;
    const r = track.getBoundingClientRect();
    let p = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    let tt = p * dur, si = pl.trimIdx;
    const tr = wallTrimState(v, vid);
    if (tr.has && tr.dur > 0) {
      tt = trimClampTime(tr.segs, tt);
      p = tt / v.duration;
      si = trimHitIndex(tr.segs, tt);
    }
    return { tt, p, si, tr };
  };
  const seek = (e) => {
    const sg = seekInfo(e);
    if (!sg) return;
    if (sg.tr.has && sg.si !== pl.trimIdx) { pl.trimIdx = sg.si; paintTrim(); }
    if (wallScrub) wallScrub.seeker.seek(sg.tt);
    pl.fill.style.width = Math.min(100, sg.p * 100) + '%';
    pl.time.textContent = clock(sg.tt);
  };
  track.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    dragSeek = true;
    hovThumbHide();
    try { track.setPointerCapture(e.pointerId); } catch (err) {}
    if (!wallScrub) {
      const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
      const was = !v.paused;
      if (was) { try { v.pause(); } catch (err) {} }
      wallScrub = { was, seeker: coalescedSeeker(v, dur) };
    }
    seek(e);
  });
  track.addEventListener('pointermove', (e) => { if (dragSeek) { e.preventDefault(); seek(e); } });
  const endSeek = () => {
    dragSeek = false;
    const s = wallScrub;
    wallScrub = null;
    if (!s) return;
    s.seeker.finish();
    if (s.was) { try { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (err) {} }
  };
  track.addEventListener('pointerup', endSeek);
  track.addEventListener('pointercancel', endSeek);
  track.addEventListener('lostpointercapture', endSeek);
  // 进度条悬浮小图：图文按段给原图/视频帧；普通视频用隐身 <video> 抽帧
  bindBarHover(track, (p) => {
    const al = pl.album && v._al ? v._al : null;
    if (al) return albumHoverInfo(al, p);
    const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
    if (!dur) return null;
    let tt = p * dur;
    const tr = wallTrimState(v, vid);
    if (tr.has && tr.dur > 0) tt = trimClampTime(tr.segs, tt);
    const src = v.currentSrc || v.src || '';
    if (!src) return null;
    return { kind: 'video', src, t: tt, label: clock(tt) };
  }, () => dragSeek || !!pl.trimDrag);
  // 起止点游标（进度条上的金色把手）：拖动设置起点 / 终点（多段时改当前选中的那段）；
  // 拖动时暂停并显示低清预览帧、进度 / 时间立即跟手，松手落库、定位到最后位置并恢复播放
  const bindTrimHandle = (hEl, which) => {
    if (!hEl) return;
    hEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
      if (!(dur > 0)) { toast('视频时长还没读出来，稍等一下再拖游标'); return; }
      const r = track.getBoundingClientRect();
      const st0 = wallTrimState(v, vid);
      const segs = st0.has ? st0.segs.map((x) => [x[0], x[1]]) : [[0, dur]];
      const idx = (pl.trimIdx >= 0 && pl.trimIdx < segs.length) ? pl.trimIdx : 0;
      pl.trimIdx = idx;
      let s0 = segs[idx][0], e0 = segs[idx][1];
      const minGap = Math.min(0.1, dur * 0.01);
      const wasPlaying = !v.paused;
      if (wasPlaying) { try { v.pause(); } catch (err) {} }
      pl.trimDrag = true;
      const pv = trimPreviewMake(v, vid, dur, true, !!pl.album);
      try { hEl.setPointerCapture(e.pointerId); } catch (err) {}
      hEl.classList.add('drag');
      const onMove = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        ev.preventDefault();
        const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
        const t = x * dur;
        if (which === 'a') s0 = Math.max(0, Math.min(e0 - minGap, t));
        else e0 = Math.min(dur, Math.max(s0 + minGap, t));
        segs[idx] = [s0, e0];
        wallPaintTrimUI(pl, segs, dur, true, idx);
        const tt = which === 'a' ? s0 : e0;
        const hx = r.left + Math.max(0, Math.min(1, tt / dur)) * r.width;
        pv.preview(tt, hx, r.top,
          (which === 'a' ? '起点 ' : '终点 ') + clock(tt) + (segs.length > 1 ? ` · 第 ${idx + 1}/${segs.length} 段` : ''));
        if (pl.fill) pl.fill.style.width = Math.min(100, (tt / dur) * 100) + '%';
        if (pl.time) pl.time.textContent = clock(tt);
      };
      const onUp = async (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', onUp, true);
        hEl.classList.remove('drag');
        pv.finish();
        const p = wallCurPanel();
        const resume = () => {
          pl.trimDrag = false;
          if (wasPlaying) { try { v.play().catch(() => {}); } catch (err) {} }
        };
        if (!p) { paintTrim(); resume(); return; }
        const allSegs = segs.map((x) => [+x[0].toFixed(3), +x[1].toFixed(3)]);
        const full = (allSegs.length === 1 && allSegs[0][0] <= 0.05 && allSegs[0][1] >= dur - 0.05);
        try {
          const body = full
            ? { action: 'trim', id: p.id, vid, s: 0, e: 0 }
            : (allSegs.length === 1
              ? { action: 'trim', id: p.id, vid, s: allSegs[0][0], e: allSegs[0][1] }
              : { action: 'trim', id: p.id, vid, segs: allSegs });
          await wallOp(body);
          // 松手定位到刚调好的位置（拖起点→该段起点；拖终点→终点，播放中会自然进入下一段/回到第一段）
          if (!full) {
            const cur = allSegs[idx] || allSegs[0];
            const go = which === 'a' ? cur[0] : cur[1];
            try { v.currentTime = go; } catch (err) {}
          }
          paintTrim();
          resume();
          if (full) toast('已清除起止点，整段播放');
          else if (allSegs.length > 1) toast(`已设 ${allSegs.length} 段起止点（按顺序循环播放）`);
          else toast(`起止点：${clock(allSegs[0][0])} ~ ${clock(allSegs[0][1])}（播到终点自动回到起点循环）`);
        } catch (err) { toast(String(err.message || err)); paintTrim(); resume(); }
      };
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('pointercancel', onUp, true);
    });
  };
  bindTrimHandle(pl.trimA, 'a');
  bindTrimHandle(pl.trimB, 'b');
  // 精选勾选：落库到面板 feats；规则排列下立刻重排（把大框让给精选），自定义排列只记状态不动位置
  const featWrap = cell.querySelector('.wfeat');
  const featBox = cell.querySelector('.wfeat input');
  if (featWrap && featBox) {
    const stopFeat = (e) => { e.stopPropagation(); };
    featWrap.addEventListener('pointerdown', stopFeat);
    featWrap.addEventListener('click', stopFeat);
    featBox.addEventListener('change', async () => {
      const p = wallCurPanel();
      if (!p) return;
      const on = !!featBox.checked;
      featWrap.classList.toggle('on', on);
      try {
        await wallOp({ action: 'feat', id: p.id, vid, on });
        const p2 = wallCurPanel();
        if (p2 && S.mode === 'wall') {
          const lb = wallLayBase(p2.layout || 'auto');
          if (lb === 'auto' || WALL_CAP[lb]) wallApplyLayout();
          wallUpdateTip();
        }
        toast(on ? '已设为精选：点击排列时优先给它更大的播放框' : '已取消精选');
      } catch (err) {
        featBox.checked = !on;
        featWrap.classList.toggle('on', !on);
        toast(String(err.message || err));
      }
    });
  }
  cell.querySelector('.wclose').onclick = async (e) => {
    e.stopPropagation();
    const p = wallCurPanel();
    if (!p) return;
    try {
      await wallOp({ action: 'remove', id: p.id, vid });
      if (S.mode === 'wall') renderWall();
      toast('已从这个面板移除');
    } catch (err) { toast(String(err.message || err)); }
  };
  // 点画面本身：和卡片悬浮播放框一样，弹出满屏播放页（不是暂停）
  // 全屏状态下 #viewPlay 不在全屏元素 #viewWall 里，直接开会被浏览器隐藏成黑屏 → 先退出全屏再打开
  cell.addEventListener('click', (e) => {
    if (e.target.closest('.wctl') || e.target.closest('.wrs')) return;
    if (Date.now() - WALL_LAST_DRAG < 350) return;
    if (wallFullOn()) {
      let done = false;
      const go = () => { if (done) return; done = true; wallOpenPlay(vid); };
      try {
        const pr = document.exitFullscreen && document.exitFullscreen();
        if (pr && pr.then) pr.then(go, go);
        setTimeout(go, 120);                 // 兜底：exitFullscreen 没回 promise 时也能打开
      } catch (err) { go(); }
      return;
    }
    wallOpenPlay(vid);
  });
  // 图片不要触发浏览器原生拖拽
  const wimg = cell.querySelector('img.wimg');
  if (wimg) wimg.addEventListener('dragstart', (e) => e.preventDefault());
  // 鼠标悬浮格播放声音：移上去只开这一格的声音（不再把其它已开声的格子静音），移开这格自动静音
  cell.addEventListener('mouseenter', () => {
    if (S.wallHoverSound === false) return;
    if (v.paused) v.play().catch(() => {});
    if (!pl.hoverSounded) {
      pl.hoverSounded = true;
      if (v.muted) wallSetOneSound(pl, true);
      WALL_SOUND_VID = vid;
    }
    wallSyncIcons();
  });
  cell.addEventListener('mouseleave', () => {
    if (!pl.hoverSounded) return;
    pl.hoverSounded = false;
    if (pl.pinned) return;                     // 手动点过小喇叭：保留这一格有声
    wallSetOneSound(pl, false);
    if (WALL_SOUND_VID === vid) WALL_SOUND_VID = '';
    wallSyncIcons();
  });

  // 把当前每个播放框的位置/大小记成归一化坐标（相对舞台宽高）+ 宽高比
  // memVid：勾了「记住自定义大小」时，传被缩放过的那一格（或这一轮滚轮缩放过的一组格子）→ 同时把它们的大小记进面板 sizes
  const saveGeo = async (quiet, memVid) => {
    const p = wallCurPanel();
    const st = el.wallStage;
    if (!p || !st) return;
    const W = st.clientWidth, H = st.clientHeight;
    if (!(W > 0 && H > 0)) return;
    const geo = {};
    $$('.wcell[data-vid]', st).forEach((c) => {
      const id = c.dataset.vid;
      const x = parseFloat(c.style.left) || 0, y = parseFloat(c.style.top) || 0;
      const w = parseFloat(c.style.width) || c.offsetWidth;
      const h = parseFloat(c.style.height) || c.offsetHeight;
      if (!(w > 0 && h > 0)) return;
      geo[id] = {
        x: +(Math.max(0, Math.min(1, x / W))).toFixed(4),
        y: +(Math.max(0, Math.min(1, y / H))).toFixed(4),
        w: +(Math.max(0.02, Math.min(1, w / W))).toFixed(4),
        ar: +(w / h).toFixed(4),
      };
    });
    const memList = Array.isArray(memVid) ? memVid : (memVid ? [String(memVid)] : []);
    const memItems = WALL_MEM_SIZE ? memList.map((v) => ({ vid: String(v), w: (geo[String(v)] || {}).w || 0 })).filter((x) => x.w > 0) : [];
    try {
      await wallOp({ action: 'geo', id: p.id, geo, layout: 'custom' });
      for (let mi = 0; mi < memItems.length; mi++) {
        await wallOp({ action: 'size', id: p.id, vid: memItems[mi].vid, w: memItems[mi].w });
      }
      const p2 = wallCurPanel();
      wallRenderLays(p2);
      if (el.wallStage) el.wallStage.dataset.wlay = 'custom';
      wallUpdateTip();
      if (!quiet) toast('已保存为「自定义」排列' + (memItems.length ? '，并记住了这一格的大小' : '（点「自动」可恢复自动排布）'));
    } catch (err) { toast(String(err.message || err)); }
  };

  // 拖拽移动播放框：任意档位都能拖；拖到舞台边「卡一下」，继续拖就贴着边等比缩小；
  // 松手后自动切换成「自定义」并保存；拖到右上角卡牌库上则隐藏进库
  let pd = null;
  cell.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.wctl') || e.target.closest('.wrs')) return;
    clearTimeout(wallWheelSaveTimer); wallWheelSaveTimer = 0;
    const st = el.wallStage; if (!st) return;
    const sr = st.getBoundingClientRect(), cr = cell.getBoundingClientRect();
    pd = {
      vid,
      x: e.clientX, y: e.clientY,
      sx: cr.left - sr.left, sy: cr.top - sr.top,
      w0: cr.width, h0: cr.height,
      snap: wallSnapRects(),     // 起手时其它框的位置：挤开始终从这份快照算，推出去不会越推越飘
      moved: false,
      swapTarget: null,
      gap: null,
    };
    try { cell.setPointerCapture(e.pointerId); } catch (err) {}
  });
  cell.addEventListener('pointermove', (e) => {
    if (!pd) return;
    const dx = e.clientX - pd.x, dy = e.clientY - pd.y;
    if (!pd.moved) {
      if (Math.hypot(dx, dy) < 6) return;
      pd.moved = true;
      WALL_BUSY = true;
      cell.classList.add('wdragging');
      document.body.classList.add('wall-dragging');
      if (el.wallLib && !el.wallLib.hidden) el.wallLib.classList.add('wide');
    }
    e.preventDefault();
    const st = el.wallStage;
    const W = st.clientWidth, H = st.clientHeight;
    const ar = pd.w0 / Math.max(1, pd.h0);
    const L = pd.sx + dx, T = pd.sy + dy;
    // 交换模式：播放框跟着手走（不出舞台），不粘连不缩小不推别人；松手落在哪个框上就只交换视频
    if (WALL_MODE === 'swap') {
      const x = Math.max(0, Math.min(W - pd.w0, L));
      const y = Math.max(0, Math.min(H - pd.h0, T));
      const r = { x, y, w: pd.w0, h: pd.h0 };
      wallSetRect(cell, r);
      let best = null, bestArea = 0;
      pd.snap.forEach((sr, id) => {
        if (id === vid) return;
        const ox = Math.min(r.x + r.w, sr.x + sr.w) - Math.max(r.x, sr.x);
        const oy = Math.min(r.y + r.h, sr.y + sr.h) - Math.max(r.y, sr.y);
        const area = (ox > 0 && oy > 0) ? ox * oy : 0;
        if (area > bestArea && area > pd.w0 * pd.h0 * 0.12) { bestArea = area; best = id; }
      });
      if (pd.swapTarget !== best) {
        $$('.wcell.wswap-over', el.wallStage).forEach((c) => c.classList.remove('wswap-over'));
        pd.swapTarget = best;
        if (best) {
          const tc = $$('.wcell[data-vid]', el.wallStage).find((c) => c.dataset.vid === best);
          if (tc) tc.classList.add('wswap-over');
        }
      }
      return;
    }
    // 贴边粘滞：顶到边框后先只贴边停住；要持续压住 WALL_EDGE_HOLD 毫秒，才进入「继续拖就贴着边缩小」，
    // 手抖碰一下界限不会把框缩掉（起手尺寸始终按 pd.w0 重算，往回拖会恢复原尺寸）
    const eL = Math.max(0, -L - WALL_STICK), eR = Math.max(0, (L + pd.w0) - (W + WALL_STICK));
    const eT = Math.max(0, -T - WALL_STICK), eB = Math.max(0, (T + pd.h0) - (H + WALL_STICK));
    const over = Math.max(eL, eR, eT * ar, eB * ar);
    let shrink = 0;
    if (over > 0.4) {
      const now = performance.now();
      if (!pd.edgeT) { pd.edgeT = now; cell.classList.add('wedge'); }
      if (now - pd.edgeT >= WALL_EDGE_HOLD) shrink = over;
    } else {
      pd.edgeT = 0;
      cell.classList.remove('wedge');
    }
    const minW = Math.min(pd.w0, Math.max(44, 60 * ar));
    const w = Math.max(minW, pd.w0 - shrink);
    const h = w / ar;
    const x = eL > 0 ? 0 : (eR > 0 ? Math.max(0, W - w) : Math.max(0, Math.min(Math.max(0, W - w), L)));
    const y = eT > 0 ? 0 : (eB > 0 ? Math.max(0, H - h) : Math.max(0, Math.min(Math.max(0, H - h), T)));
    const r = { x, y, w, h };
    wallSetRect(cell, r);
    if (WALL_MODE === 'squeeze') {
      wallSqueezeHover(pd, r, W, H);
    } else {
      // 磁吸方向：移动框中心相对起手中心的位移（手往哪拖就往哪推）
      wallApplyPush(pd.snap, vid, r, W, H,
        { x: (r.x + r.w / 2) - (pd.sx + pd.w0 / 2), y: (r.y + r.h / 2) - (pd.sy + pd.h0 / 2) });
    }
  });
  const finishDrag = (ok, ev) => {
    if (!pd) return;
    const d = pd; pd = null;
    const lib = el.wallLib;
    let libHit = false;
    if (lib && !lib.hidden && ev && ev.clientX != null) {
      const lr = lib.getBoundingClientRect();
      libHit = ev.clientX >= lr.left && ev.clientX <= lr.right && ev.clientY >= lr.top && ev.clientY <= lr.bottom;
    }
    cell.classList.remove('wdragging');
    cell.classList.remove('wedge');
    document.body.classList.remove('wall-dragging');
    if (el.wallLib) el.wallLib.classList.remove('wide', 'drop-on');
    WALL_BUSY = false;
    wallGapHide();
    if (!d.moved) return;
    WALL_LAST_DRAG = Date.now();
    $$('.wcell.wswap-over', el.wallStage).forEach((c) => c.classList.remove('wswap-over'));
    if (WALL_MODE === 'swap') {
      // 先把拖走的框放回原位再交换（否则会把拖到的位置当成原位置存进 geo）
      wallSetRect(cell, { x: d.sx, y: d.sy, w: d.w0, h: d.h0 });
      if (!ok) return;
      if (libHit) { wallLibHide(vid); return; }
      if (d.swapTarget && d.swapTarget !== vid) { wallSwapVids(vid, d.swapTarget); return; }
      toast('交换模式：把播放框拖到另一个播放框上松手，只交换视频（位置都不变）');
      return;
    }
    if (WALL_MODE === 'squeeze') {
      // 挤开模式：松手时把交界线上的小缝隙真正撑开，把拖着的视频插进去并重新铺满
      if (!ok) { wallSetRect(cell, { x: d.sx, y: d.sy, w: d.w0, h: d.h0 }); return; }
      if (libHit) { wallLibHide(vid); return; }
      if (d.gap && wallSqueezeDrop(d.snap, vid, d.gap, el.wallStage.clientWidth, el.wallStage.clientHeight)) {
        saveGeo(false, '');
        return;
      }
      wallSetRect(cell, { x: d.sx, y: d.sy, w: d.w0, h: d.h0 });
      toast('挤开模式：把播放框拖到其它视频的交界线上（自动挤开一条小缝）再松手，就会真正插进去把周围挤开');
      return;
    }
    if (!ok) return;
    if (libHit) { wallLibHide(vid); return; }
    const curW = parseFloat(cell.style.width) || cell.offsetWidth;
    saveGeo(false, (WALL_MEM_SIZE && Math.abs(curW - d.w0) > 2) ? vid : '');
  };
  cell.addEventListener('pointerup', (e) => finishDrag(true, e));
  cell.addEventListener('pointercancel', (e) => finishDrag(false, e));
  cell.addEventListener('lostpointercapture', (e) => finishDrag(false, e));

  // Ctrl(或 Alt)+鼠标滚轮：缩放单个播放框（以光标为锚点等比缩放，切「自定义」并落库；联动档位会把周围框推开 / 收紧）
  // 滚轮缩放单格（以光标为锚点等比缩放，切「自定义」并落库；联动档位会把周围框推开 / 收紧）：
  // · 非全屏：在格子上滚普通滚轮 = 缩放（旧方案不变）；黑背景区普通滚轮交给舞台「切换面板」
  // · 全屏：普通滚轮覆盖为「切换面板」（格子也不拦截，冒泡给舞台）；Ctrl/Alt+滚轮仍是缩放
  cell.addEventListener('wheel', (e) => {
    if (!e.deltaY) return;
    const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (!(e.ctrlKey || e.altKey) && fs) return;
    e.preventDefault();
    e.stopPropagation();
    if (WALL_MODE === 'swap') return;       // 交换模式：位置大小都不变，滚轮不缩放
    wallRaise(cell);
    const st = el.wallStage; if (!st) return;
    const W = st.clientWidth, H = st.clientHeight;
    if (!(W > 20 && H > 20)) return;
    const sr = st.getBoundingClientRect(), cr = cell.getBoundingClientRect();
    const w0 = cr.width, h0 = cr.height;
    if (!(w0 > 1 && h0 > 1)) return;
    const ar = w0 / h0;
    const fx = Math.max(0, Math.min(1, (e.clientX - cr.left) / w0));
    const fy = Math.max(0, Math.min(1, (e.clientY - cr.top) / h0));
    const step = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const minW = Math.min(w0, Math.max(44, 60 * ar));
    const maxW = Math.min(W, H * ar);
    const w = Math.min(maxW, Math.max(minW, w0 * step));
    if (Math.abs(w - w0) < 0.05) return;
    const h = w / ar;
    let x = (e.clientX - sr.left) - fx * w;
    let y = (e.clientY - sr.top) - fy * h;
    x = Math.max(0, Math.min(W - w, x));
    y = Math.max(0, Math.min(H - h, y));
    const r = { x, y, w, h };
    const snap = wallSnapRects();
    const s0 = snap.get(vid);
    WALL_BUSY = true;
    wallSetRect(cell, r);
    wallApplyPush(snap, vid, r, W, H, s0
      ? { x: (r.x + r.w / 2) - (s0.x + s0.w / 2), y: (r.y + r.h / 2) - (s0.y + s0.h / 2) }
      : null);
    WALL_BUSY = false;
    WALL_LAST_DRAG = Date.now();
    st.dataset.wlay = 'custom';
    wallUpdateTip();
    clearTimeout(wallWheelSaveTimer);
    if (WALL_MEM_SIZE) WALL_WHEEL_MEMS[vid] = 1;
    wallWheelSaveTimer = setTimeout(() => {
      wallWheelSaveTimer = 0;
      const mv = Object.keys(WALL_WHEEL_MEMS);
      WALL_WHEEL_MEMS = {};
      saveGeo(true, mv);
    }, 450);
  }, { passive: false });

  // 拖四角改播放框大小：保持视频宽高比不变（放大/缩小都还是视频本身的比例，不裁剪不补黑边）
  $$('.wrs', cell).forEach((h) => {
    const dir = h.dataset.wrs || 'se';
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || WALL_MODE === 'swap') return;   // 交换模式不缩放播放框
      e.preventDefault(); e.stopPropagation();
      clearTimeout(wallWheelSaveTimer); wallWheelSaveTimer = 0;
      const st = el.wallStage;
      const W = st.clientWidth, H = st.clientHeight;
      const x = parseFloat(cell.style.left) || cell.offsetLeft;
      const y = parseFloat(cell.style.top) || cell.offsetTop;
      const w = parseFloat(cell.style.width) || cell.offsetWidth;
      const hh = parseFloat(cell.style.height) || cell.offsetHeight;
      if (!(w > 0 && hh > 0)) return;
      WALL_BUSY = true;
      wallResize = {
        dir, cell, h,
        px: e.clientX, py: e.clientY,
        w0: w, ar: w / hh,
        ax: dir.includes('e') ? x : x + w,     // 对角锚点（固定不动的那一角）
        ay: dir.includes('s') ? y : y + hh,
        W, H, moved: false,
        snap: wallSnapRects(),
      };
      try { h.setPointerCapture(e.pointerId); } catch (err) {}
    });
    h.addEventListener('pointermove', (e) => {
      const rs = wallResize;
      if (!rs || rs.cell !== cell || rs.h !== h) return;
      e.preventDefault(); e.stopPropagation();
      const dx = e.clientX - rs.px, dy = e.clientY - rs.py;
      if (!rs.moved) {
        if (Math.hypot(dx, dy) < 2) return;
        rs.moved = true;
        cell.classList.add('wresizing');
      }
      const signX = rs.dir.includes('e') ? 1 : -1;
      const signY = rs.dir.includes('s') ? 1 : -1;
      // 横向拖动和纵向拖动换算成同一量纲，取更明显的那个变化量
      const dw = Math.abs(dx) >= Math.abs(dy * rs.ar) ? dx * signX : dy * signY * rs.ar;
      const maxWx = rs.dir.includes('e') ? (rs.W - rs.ax) : rs.ax;
      const maxWy = (rs.dir.includes('s') ? (rs.H - rs.ay) : rs.ay) * rs.ar;
      const maxW = Math.max(48, Math.min(maxWx, maxWy));
      const w = Math.max(48, Math.min(maxW, rs.w0 + dw));
      const hh = w / rs.ar;
      const nx = rs.dir.includes('e') ? rs.ax : rs.ax - w;
      const ny = rs.dir.includes('s') ? rs.ay : rs.ay - hh;
      const r = { x: Math.max(0, nx), y: Math.max(0, ny), w, h: hh };
      wallSetRect(cell, r);
      const s0 = rs.snap.get(vid);
      wallApplyPush(rs.snap, vid, r, rs.W, rs.H, s0
        ? { x: (r.x + r.w / 2) - (s0.x + s0.w / 2), y: (r.y + r.h / 2) - (s0.y + s0.h / 2) }
        : null);
    });
    const endResize = (ok) => {
      const rs = wallResize;
      if (!rs || rs.cell !== cell || rs.h !== h) return;
      wallResize = null;
      WALL_BUSY = false;
      cell.classList.remove('wresizing');
      if (!rs.moved) return;
      WALL_LAST_DRAG = Date.now();
      if (ok) saveGeo(false, WALL_MEM_SIZE ? vid : '');
    };
    h.addEventListener('pointerup', () => endResize(true));
    h.addEventListener('pointercancel', () => endResize(false));
    h.addEventListener('lostpointercapture', () => endResize(false));
  });
}

// 大屏格子点开 → 满屏播放页，播放队列就是当前面板里的视频（图文作品也能正常轮播）
async function wallOpenPlay(vid) {
  const p = wallCurPanel();
  if (!p) return;
  const items = (p.items || []).slice();
  const i = items.findIndex((x) => String(x.id) === String(vid));
  if (i < 0) return;
  const it = items[i];
  if (it && it._seg != null && it._base) {
    // 单独加入的图文视频段：打开它所属的整条图文作品，直接跳到这一段开始播（关掉播放页照样回大屏）
    const d = await api('/api/items?id=' + encodeURIComponent(it._base) + '&limit=1').catch(() => ({}));
    const baseIt = (d.items || [])[0];
    if (!baseIt) { toast('所属图文作品不在本地库了'); return; }
    wallStopAll();
    S.playList = [baseIt];
    S.wallPlay = true;
    // 播的是整条图文作品，但起止点要落在面板里这个条目 key（可能是 ~sN 或 ~sN~cN）上
    S.wallEntry = String(vid);
    S.wallEntryPin = String(vid);
    S.openSegIdx = Number(it._seg) || 0;
    S.dyImg = 0;
    el.pImg.hidden = true;
    el.video.hidden = false;
    S.playing = true;
    el.viewPlay.hidden = false;
    updateSeg();
    pushRoute('#/v/' + encodeURIComponent(baseIt.id));
    showFeed(0);
    return;
  }
  wallStopAll();
  S.playList = items;
  S.wallPlay = true;      // 从大屏进的满屏播放页：地址要写 #/v/<id>（不受 playList 队列影响）
  S.wallEntry = String(vid);
  S.wallEntryPin = '';
  S.dyImg = 0;
  el.pImg.hidden = true;
  el.video.hidden = false;
  S.playing = true;
  el.viewPlay.hidden = false;
  updateSeg();
  pushRoute('#/v/' + encodeURIComponent(items[i].id));
  showFeed(i);
}

/* ── 系统外部视频文件直接拖进大屏播放（上传到 data/wall_ext，不入本地库） ── */
function wallHasFiles(e) {
  const dt = e.dataTransfer;
  if (!dt) return false;
  try { if (dt.types && Array.prototype.indexOf.call(dt.types, 'Files') >= 0) return true; } catch (err) {}
  return !!(dt.files && dt.files.length);
}
function wallIsVideoFile(f) {
  if (!f) return false;
  const n = String(f.name || '').toLowerCase();
  if (/\.(mp4|mov|m4v|mkv|webm|flv|avi|ts|wmv|mpg|mpeg)$/.test(n)) return true;
  return /^video\//.test(String(f.type || '').toLowerCase());
}
function wallExtVeil(on) {
  const v = document.getElementById('wallDrop');
  if (v) v.hidden = !on;
}
async function wallExtDropFiles(files, clientX, clientY) {
  const st = el.wallStage;
  if (!st) return;
  let p = wallCurPanel();
  try {
    if (!p) {
      const d = await wallOp({ action: 'create', name: '拖入视频' });
      if (d && d.id) wallSaveSel(d.id);
      p = wallCurPanel();
    }
    if (!p) { toast('没有可用的大屏面板'); return; }
    let added = 0, last = '';
    for (let fi = 0; fi < files.length; fi++) {
      const f = files[fi];
      const resp = await fetch('/api/wall/ext?name=' + encodeURIComponent(f.name || ('video' + (fi + 1) + '.mp4')), {
        method: 'POST',
        headers: { 'Content-Type': f.type || 'application/octet-stream' },
        body: f,
      });
      const d = await resp.json().catch(() => ({}));
      if (!d || !d.ok || !d.id) { toast('上传失败：' + ((d && d.error) || ('HTTP ' + resp.status))); continue; }
      const sr = st.getBoundingClientRect();
      const W = Math.max(1, st.clientWidth || sr.width), H = Math.max(1, st.clientHeight || sr.height);
      let lx = clientX - sr.left, ly = clientY - sr.top;
      if (!(lx >= 0 && lx <= W && ly >= 0 && ly <= H)) { lx = W / 2; ly = H / 2; }
      // 先按竖屏比例给个落地框（多个文件依次往右下错开）；视频元数据到了会按真实比例自动校正
      const ar = 0.5625;
      let h = H * 0.45, w = h * ar;
      if (w > W * 0.5) { w = W * 0.5; h = w / ar; }
      const off = (added % 6) * 26;
      const x = Math.max(0, Math.min(W - w, lx - w / 2 + off));
      const y = Math.max(0, Math.min(H - h, ly - h / 2 + off));
      const geo = { x: +(x / W).toFixed(4), y: +(y / H).toFixed(4), w: +(w / W).toFixed(4), ar: +(w / h).toFixed(4) };
      await wallOp({ action: 'place', id: p.id, vid: d.id, geo });
      added++;
      last = d.title || f.name || '';
    }
    if (added) {
      if (S.mode === 'wall') renderWall();
      toast(`已把 ${added} 个外部视频拖进大屏播放${last ? '：' + last : ''}`);
    }
  } catch (err) {
    toast('拖入失败：' + String((err && err.message) || err));
  }
}
function bindWallExtDrop() {
  const vw = el.viewWall;
  if (!vw) return;
  let depth = 0;
  vw.addEventListener('dragenter', (e) => {
    if (!wallHasFiles(e)) return;
    e.preventDefault(); depth++;
    wallExtVeil(true);
  });
  vw.addEventListener('dragover', (e) => {
    if (!wallHasFiles(e)) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'copy'; } catch (err) {}
    wallExtVeil(true);
  });
  vw.addEventListener('dragleave', (e) => {
    if (!wallHasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth <= 0 && !vw.contains(e.relatedTarget)) wallExtVeil(false);
  });
  vw.addEventListener('drop', (e) => {
    if (!wallHasFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    depth = 0; wallExtVeil(false);
    const files = Array.prototype.slice.call(e.dataTransfer.files || []).filter(wallIsVideoFile);
    if (!files.length) { toast('拖进来的文件里没有可播放的视频（支持 mp4 / mov / mkv / webm 等）'); return; }
    wallExtDropFiles(files, e.clientX, e.clientY);
  });
}

function renderWall() {
  if (S.mode !== 'wall' || S.page !== 'wall') { wallStopAll(); return; }
  wallStopAll();
  const p = wallCurPanel();
  wallRenderTabs();
  wallRenderLays(p);
  if (el.wallHoverSound) el.wallHoverSound.checked = S.wallHoverSound !== false;
  if (el.wallMemSize) el.wallMemSize.checked = !!WALL_MEM_SIZE;
  wallModeSync();
  if (!p) {
    el.wallStage.hidden = true;
    el.wallEmpty.hidden = false;
    el.wallEmpty.innerHTML = `<svg class="i"><use href="#i-wall"/></svg><b>还没有大屏面板</b>
      <span>点上面的 + 新建一个面板，然后去任意播放页点底部「加入面板」把视频加进来</span>
      <button type="button" class="wall-btn primary" id="wallEmptyNew">＋ 新建面板</button>`;
    const b = document.getElementById('wallEmptyNew');
    if (b) b.onclick = () => wallCreate();
    el.wallTip.textContent = '';
    return;
  }
  el.wallEmpty.hidden = true;
  el.wallStage.hidden = false;
  const vids = p.vids || [];
  const items = p.items || [];
  const geo = p.geo || {};
  // 自动 / 自定义：显示全部；固定档位：前 N 个正常排，放不下的进右上角卡牌库；
  // 但固定档位里超出格数、又带 geo 的（从卡牌库拖到黑背景空位放进去的）仍要摆在舞台上
  const lay = p.layout || 'auto';
  const layBase = wallLayBase(lay);
  const isFixed = !!WALL_CAP[layBase];
  const customHide = layBase === 'custom';
  // 固定档位：前 N 个正常排，放不下的进卡牌库；超出格数但带 geo（从卡牌库拖到黑背景空位放进去的）仍摆在舞台上
  // 自定义：panel.hidden 里的视频收进卡牌库（可把播放框拖进卡牌库隐藏 / 拖卡片回舞台放回）
  // 自动：显示全部
  let shownVids, hiddenVids, promoted = [];
  if (isFixed) {
    const cap = WALL_CAP[layBase];
    const baseVids = vids.slice(0, cap);
    const extraVids = vids.slice(cap);
    promoted = extraVids.filter((v) => geo[v] && items.some((x) => String(x.id) === String(v)));
    hiddenVids = extraVids.filter((v) => !promoted.includes(v));
    shownVids = baseVids.concat(promoted);
  } else if (customHide) {
    const hidSet = new Set(p.hidden || []);
    shownVids = vids.filter((v) => !hidSet.has(v));
    hiddenVids = vids.filter((v) => hidSet.has(v));
  } else {
    shownVids = vids.slice();
    hiddenVids = [];
  }
  el.wallStage.dataset.layout = lay;
  el.wallStage.dataset.wlay = layBase;
  const cells = [];
  let missing = 0, shown = 0;
  shownVids.forEach((vid) => {
    const it = items.find((x) => String(x.id) === String(vid));
    if (!it) { missing++; return; }
    shown++;
    cells.push(wallCellHTML(vid, it, promoted.includes(vid)));
  });
  WALL_INFO = { shown, missing, hidden: hiddenVids.length };
  el.wallStage.innerHTML = cells.join('');
  wallRenderLib(hiddenVids, items, customHide);
  WALL_PLAYERS = [];
  $$('.wcell[data-vid]', el.wallStage).forEach(bindWallCell);
  wallApplyLayout();
  requestAnimationFrame(() => { if (S.mode === 'wall') wallApplyLayout(); });
  // 全部同时播放（默认静音，浏览器允许静音自动播放）
  WALL_PLAYERS.forEach((pl) => { pl.v.play().catch(() => {}); });
  wallSyncIcons();
}

async function wallCreate() {
  const n = ((S.wall && S.wall.panels) || []).length + 1;
  try {
    const d = await wallOp({ action: 'create', name: '面板 ' + n });
    wallSaveSel(d.id);
    if (S.mode === 'wall') renderWall();
    toast(`已新建「面板 ${n}」，把鼠标移到标签上可改名 / 克隆 / 删除`);
  } catch (e) { toast(String(e.message || e)); }
}

async function wallRenamePanel(pid) {
  const p = ((S.wall && S.wall.panels) || []).find((x) => x.id === pid);
  if (!p) return;
  const name = prompt('面板名称：', p.name || '');
  if (name === null) return;
  const nm = name.trim().slice(0, 40);
  if (!nm || nm === p.name) return;
  try {
    await wallOp({ action: 'rename', id: p.id, name: nm });
    if (S.mode === 'wall') renderWall();
  } catch (err) { toast(String(err.message || err)); }
}

async function wallClonePanel(pid) {
  try {
    const d = await wallOp({ action: 'clone', id: pid });
    if (d.id) wallSaveSel(d.id);
    if (S.mode === 'wall') renderWall();
    toast('已克隆出一个新面板');
  } catch (err) { toast(String(err.message || err)); }
}

async function wallDeletePanel(pid) {
  const ps = (S.wall && S.wall.panels) || [];
  const idx = ps.findIndex((x) => x.id === pid);
  if (idx < 0) return;
  const p = ps[idx];
  const ok = await askConfirm({
    title: '删除面板',
    text: `删除面板「${p.name || '未命名'}」？只会删掉这个面板的配置，里面的视频文件和本地库不受影响。`,
    ok: '删除', danger: true,
  });
  if (!ok) return;
  try {
    await wallOp({ action: 'delete', id: p.id });
    if (S.wallSel === p.id) {
      const left = ((S.wall && S.wall.panels) || []);
      wallSaveSel(left.length ? left[Math.min(idx, left.length - 1)].id : 0);
    }
    if (S.mode === 'wall') renderWall();
    toast('已删除面板');
  } catch (err) { toast(String(err.message || err)); }
}

/* ── 播放页「加入面板」上拉框 ── */
// 图文作品：WALL_SHEET_VID 可以是整条图文（<id>，轮播）或其中某段单独视频（<id>~s<素材下标>），
// 两者在面板里各占一条、互不影响；WALL_SHEET_SEGS 记着这条图文里的视频段
let WALL_SHEET_BASE = '';
let WALL_SHEET_SEGS = [];
async function wallOpenSheet() {
  const it = curItem();
  if (!it || it._ext || it._dy || String(it.id || '').startsWith('dy_')) {
    toast('线上抖音作品不能加入大屏面板（只支持本地视频）');
    return;
  }
  let base = String(it.id || '');
  // 如果当前播的是同一视频的多份片段副本（id 带 ~cN），加入面板时按基础条目算
  if (/~c\d+$/.test(base)) base = String(it._clipBase || base.replace(/~c\d+$/, ''));
  WALL_SHEET_BASE = base;
  WALL_SHEET_VID = base;
  WALL_SHEET_SEGS = [];
  const files = (it.album && it.album.files) || [];
  let vn = 0;
  files.forEach((f, idx) => {
    if (f && f.k === 'video') { vn += 1; WALL_SHEET_SEGS.push({ idx, n: vn }); }
  });
  el.wallSheetSub.textContent = '@' + showName(it) + (titleOf(it) ? ' · ' + titleOf(it) : '');
  el.wallSheetNewName.value = '';
  el.wallSheetMask.hidden = false;
  requestAnimationFrame(() => el.wallSheetMask.classList.add('show'));
  try { await loadWall(false); } catch (e) { toast('读取面板失败：' + String(e.message || e)); }
  if (el.wallSheetMask.hidden) return;
  renderWallSheetPick();
  renderWallSheet();
}
function wallSheetClose() {
  el.wallSheetMask.classList.remove('show');
  el.wallSheetMask.hidden = true;
  WALL_SHEET_VID = '';
  WALL_SHEET_BASE = '';
  WALL_SHEET_SEGS = [];
}
// 图文作品「加入内容」选择条：整套图文轮播 / 单独视频 1、2…（各段是独立条目）
function renderWallSheetPick() {
  const box = el.wallSheetPick;
  if (!box) return;
  if (!WALL_SHEET_SEGS.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const base = WALL_SHEET_BASE;
  box.innerHTML = `<span class="ws-pick-lab">加入内容</span>` +
    `<button type="button" class="ws-pick-chip${WALL_SHEET_VID === base ? ' on' : ''}" data-wallpick="${esc(base)}" title="整套图文轮播：图片 + 视频段 + 背景音乐，作为一个轮播作品加入面板">整套图文 · 轮播</button>` +
    WALL_SHEET_SEGS.map((sg) => {
      const id = base + '~s' + sg.idx;
      return `<button type="button" class="ws-pick-chip${WALL_SHEET_VID === id ? ' on' : ''}" data-wallpick="${esc(id)}" title="只把这条图文里的第 ${sg.n} 段视频单独加入面板（大屏里当普通视频循环播放，和整套图文互不影响）">单独视频 ${sg.n}</button>`;
    }).join('');
}
function renderWallSheet() {
  const ps = (S.wall && S.wall.panels) || [];
  if (!ps.length) {
    el.wallSheetList.innerHTML = '<div class="ws-empty">还没有面板，在下面输入名字新建一个并加入当前视频</div>';
    return;
  }
  el.wallSheetList.innerHTML = ps.map((p) => {
    const vids = p.vids || [];
    // 同一个视频可以在面板里有基础条目 + 多个 `~cN` 片段副本；这里按「基础条目」判断是否已加入
    const copies = vids.filter((x) => wallEntryBase(x) === WALL_SHEET_VID).length;
    const has = copies > 0;
    const full = vids.length >= WALL_MAX;
    const rowFull = full && !has;
    const canDup = has && !full;
    const st = has ? (copies > 1 ? `已加入 ×${copies}` : '已加入 ✓') : (full ? '已满' : '加入');
    return `<div class="ws-item${has ? ' has' : ''}">
      <button type="button" class="ws-row${has ? ' on' : ''}${rowFull ? ' full' : ''}" data-wpid="${p.id}"${rowFull ? ' disabled' : ''}>
        <span class="ws-ico"><svg class="i"><use href="#i-wall"/></svg></span>
        <span class="ws-name">${esc(p.name || '未命名')}</span>
        <span class="ws-n">${vids.length}/${WALL_MAX}</span>
        <span class="ws-st">${st}</span>
      </button>
      ${has ? `<button type="button" class="ws-dup" data-wdup="${p.id}"${canDup ? '' : ' disabled'} title="${canDup ? '再把这个视频加入这个面板一次：作为独立条目，可以单独设置不同的起止点片段' : '面板已满'}">＋再加一段</button>` : ''}
    </div>`;
  }).join('');
}
function wallSheetTargetName() {
  const seg = wallSegOf(WALL_SHEET_VID);
  if (!seg) return '';
  const sg = WALL_SHEET_SEGS.find((x) => x.idx === seg.idx);
  return sg ? `单独视频 ${sg.n}` : '单独视频';
}
async function wallSheetToggle(pid) {
  const vid = WALL_SHEET_VID;
  if (!vid || !pid) return;
  const p = ((S.wall && S.wall.panels) || []).find((x) => x.id === pid);
  if (!p) return;
  const entries = (p.vids || []).filter((x) => wallEntryBase(x) === WALL_SHEET_VID);
  const has = entries.length > 0;
  const what = wallSheetTargetName();
  try {
    // 移出时把这个视频在面板里的基础条目和所有 ~cN 片段副本一起移走（单个片段的移除在大屏格子的 × 上）
    await wallOp(has ? { action: 'remove', id: pid, vid, all: 1 } : { action: 'add', id: pid, vid });
    renderWallSheet();
    if (S.mode === 'wall') renderWall();
    const extra = has && entries.length > 1 ? `（含 ${entries.length - 1} 个片段副本）` : '';
    toast(what
      ? (has ? `已从「${p.name || '未命名'}」移出${what}${extra}` : `已把${what}加入「${p.name || '未命名'}」`)
      : (has ? `已从「${p.name || '未命名'}」移出${extra}` : `已加入「${p.name || '未命名'}」`));
  } catch (err) { toast(String(err.message || err)); }
}
// 「＋再加一段」：同一个视频/视频段再往这个面板里加一份（独立条目 `<基础条目>~cN`），
// 每份可以各自设置不同的起止点片段；如果正在播放页看的就是它，顺便把游标目标切到新片段
async function wallSheetAddDup(pid) {
  const vid = WALL_SHEET_VID;
  if (!vid || !pid) return;
  const p = ((S.wall && S.wall.panels) || []).find((x) => x.id === pid);
  if (!p) return;
  if ((p.vids || []).length >= WALL_MAX) return toast(`面板最多 ${WALL_MAX} 个视频`);
  const what = wallSheetTargetName();
  try {
    const d = await wallOp({ action: 'add', id: pid, vid, dup: true });
    const nv = d && d.vid ? String(d.vid) : '';
    renderWallSheet();
    if (S.mode === 'wall') renderWall();
    const curP = wallCurPanel();
    if (nv && S.wallPlay && S.playing && curP && curP.id === pid) {
      S.wallEntry = nv;
      S.wallEntryPin = nv;
      playTrimPaint();
      toast(`${what ? '已把' + what : '已把视频'}再加一段到「${p.name || '未命名'}」：现在拖起止点游标就是给这个新片段设`);
    } else {
      toast(`${what ? '已把' + what : '已把视频'}再加入「${p.name || '未命名'}」一次（新片段可单独设起止点）`);
    }
  } catch (err) { toast(String(err.message || err)); }
}
async function wallSheetCreate() {
  const vid = WALL_SHEET_VID;
  if (!vid) return;
  const np = ((S.wall && S.wall.panels) || []).length + 1;
  const name = (el.wallSheetNewName.value || '').trim().slice(0, 40) || ('面板 ' + np);
  const btn = el.wallSheetNew;
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const d = await wallOp({ action: 'create', name });
    await wallOp({ action: 'add', id: d.id, vid });
    el.wallSheetNewName.value = '';
    renderWallSheet();
    if (S.mode === 'wall') { wallSaveSel(d.id); renderWall(); }
    const what = wallSheetTargetName();
    toast(what ? `已新建「${name}」并加入${what}` : `已新建「${name}」并加入`);
  } catch (err) { toast(String(err.message || err)); }
  btn.disabled = false;
}

function bindWall() {
  if (!el.wallTabs) return;
  // 窗口 / 舞台尺寸变化时重新按比例铺播放框（不重建 DOM）
  window.addEventListener('resize', () => { if (S.mode === 'wall') wallApplyLayout(); });
  if (window.ResizeObserver && el.wallStage) {
    try {
      new ResizeObserver(() => { if (S.mode === 'wall') wallApplyLayout(); }).observe(el.wallStage);
    } catch (e) {}
  }
  el.wallTabs.addEventListener('click', (e) => {
    const act = e.target.closest('[data-wact]');
    if (act) {
      e.stopPropagation();
      const pid = Number(act.dataset.wpid) || 0;
      if (act.dataset.wact === 'copy') wallClonePanel(pid);
      else if (act.dataset.wact === 'rename') wallRenamePanel(pid);
      else if (act.dataset.wact === 'del') wallDeletePanel(pid);
      return;
    }
    const b = e.target.closest('.wall-tab[data-wpid]');
    if (!b) return;
    wallSaveSel(Number(b.dataset.wpid) || 0);
    renderWall();
  });
  el.wallTabs.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('[data-wact]')) return;
    const b = e.target.closest('.wall-tab[data-wpid]');
    if (!b) return;
    e.preventDefault();
    wallSaveSel(Number(b.dataset.wpid) || 0);
    renderWall();
  });
  // 大屏下左右方向键切换面板（上一个 / 下一个，首尾循环）；全屏模式下同样生效。
  // 输入框、档位游标（它自己用左右键收展档位）、拖拽中、弹层打开时不动。
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (S.mode !== 'wall' || S.page !== 'wall' || S.playing) return;
    if (WALL_BUSY || document.body.classList.contains('wall-lay-dragging')) return;
    if (el.askModal && !el.askModal.hidden) return;
    if (el.modal && !el.modal.hidden) return;
    if (el.wallSheetMask && !el.wallSheetMask.hidden) return;
    const pkBox = document.getElementById('pickModal');
    if (pkBox && !pkBox.hidden) return;
    const moBox = document.getElementById('matOrdModal');
    if (moBox && !moBox.hidden) return;
    const isField = (n) => !!n && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA'
      || n.tagName === 'SELECT' || n.isContentEditable);
    const ae = document.activeElement;
    if (isField(ae) || isField(e.target)) return;
    if (ae && ae.closest && ae.closest('#wallLays .wall-lay-grip')) return;
    if (e.target && e.target.closest && e.target.closest('#wallLays .wall-lay-grip')) return;
    e.preventDefault();
    wallStepPanel(e.key === 'ArrowRight' ? 1 : -1);
  });
  // 大屏滚轮切换面板：向上滚 = 左键（上一个），向下滚 = 右键（下一个），首尾循环。
  // 只有「黑背景」或全屏模式下才切：非全屏时鼠标在格子上滚还是旧方案（缩放单格，格子自己处理并拦掉冒泡）；
  // 全屏模式下格子也放行（普通滚轮覆盖为切面板），Ctrl/Alt+滚轮缩放仍由格子 stopPropagation 拦截。
  let wallWheelAcc = 0, wallWheelAt = 0, wallWheelLock = 0;
  el.wallStage.addEventListener('wheel', (e) => {
    if (e.defaultPrevented) return;
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (S.mode !== 'wall' || S.page !== 'wall' || S.playing) return;
    const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (!fs && e.target && e.target.closest && e.target.closest('.wcell')) return;
    if (WALL_BUSY || document.body.classList.contains('wall-lay-dragging')) return;
    if (el.askModal && !el.askModal.hidden) return;
    if (el.modal && !el.modal.hidden) return;
    if (el.wallSheetMask && !el.wallSheetMask.hidden) return;
    const pkBox = document.getElementById('pickModal');
    if (pkBox && !pkBox.hidden) return;
    const moBox2 = document.getElementById('matOrdModal');
    if (moBox2 && !moBox2.hidden) return;
    if (!e.deltaY) return;
    e.preventDefault();
    const now = Date.now();
    if (now - wallWheelAt > 260) wallWheelAcc = 0;
    wallWheelAt = now;
    wallWheelAcc += e.deltaY;
    if (Math.abs(wallWheelAcc) < 40) return;
    const dir = wallWheelAcc > 0 ? 1 : -1;      // 向下滚 → 下一个；向上滚 → 上一个（= ← 左键）
    wallWheelAcc = 0;
    if (now - wallWheelLock < 220) return;      // 触控板一次滑动别连切好几个面板
    wallWheelLock = now;
    wallStepPanel(dir);
  }, { passive: false });
  // 档位游标：按住左右拖，往左收起多格档位、往右展开（最多收到「单屏」后面）
  el.wallLays.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest && e.target.closest('.wall-lay-grip');
    if (!grip || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const lays = el.wallLays;
    const box = document.getElementById('wallLayExtra');
    const exBtns = box ? $$('.wall-lay', box) : [];
    const exW = exBtns.map((b, i) => WALL_LAY_BTN_W[i] || b.offsetWidth || 34);
    const headBtns = $$('.wall-lay', lays).filter((b) => !b.closest('.wall-lay-extra'));
    const GAP = 4;
    const baseW = headBtns.reduce((s, b) => s + b.offsetWidth, 0) + GAP * Math.max(0, headBtns.length - 1);
    const boundX = (k) => { let x = baseW + GAP; for (let i = 0; i < k; i++) x += exW[i] + GAP; return x; };
    try { grip.setPointerCapture(e.pointerId); } catch (err) {}
    grip.classList.add('dragging'); document.body.classList.add('wall-lay-dragging');
    const onMove = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      ev.preventDefault();
      const lr = lays.getBoundingClientRect();
      const x = ev.clientX - lr.left;
      let bestK = 0, bestD = Infinity;
      for (let k = 0; k <= exW.length; k++) {
        const d = Math.abs(x - boundX(k));
        if (d < bestD) { bestD = d; bestK = k; }
      }
      if (bestK !== WALL_LAY_SHOW) wallLayApplyShow(bestK, false);
    };
    const onUp = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      grip.classList.remove('dragging'); document.body.classList.remove('wall-lay-dragging');
      wallLayApplyShow(WALL_LAY_SHOW, true);
    };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
  el.wallLays.addEventListener('keydown', (e) => {
    const grip = e.target.closest && e.target.closest('.wall-lay-grip');
    if (!grip) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); wallLayApplyShow(WALL_LAY_SHOW - 1, true); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); wallLayApplyShow(WALL_LAY_SHOW + 1, true); }
    else if (e.key === 'Home') { e.preventDefault(); wallLayApplyShow(0, true); }
    else if (e.key === 'End') { e.preventDefault(); wallLayApplyShow(WALL_LAY_MAX, true); }
  });
  el.wallLays.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-wlay]');
    if (!b || WALL_LAY_SW) return;
    const p = wallCurPanel();
    if (!p) return;
    const want = b.dataset.wlay;
    const cur = p.layout || 'auto';
    let next = want;
    // 已经在这个档位：再点一次 → 同格数换下一种排法（四宫格 2×2 → 1×4 → 2×2；自动档在几种自动排法间循环，默认最满屏）
    if (wallLayBase(cur) === want) {
      next = wallLayNext(cur);
      if (!next || next === cur) return;
    }
    WALL_LAY_SW = true;
    try {
      await wallOp({ action: 'layout', id: p.id, layout: next });
      if (S.mode === 'wall') renderWall();
    } catch (err) { toast(String(err.message || err)); }
    finally { WALL_LAY_SW = false; }
  });
  el.wallNew.onclick = () => wallCreate();
  bindWallExtDrop();
  if (el.wallFull) {
    el.wallFull.onclick = wallToggleFull;
    document.addEventListener('fullscreenchange', wallFullSync);
    wallFullSync();
  }
  el.wallPlayAll.onclick = () => {
    // 一个按钮切换：只要有格子在播 → 全部暂停；全部暂停着 → 全部播放
    const anyPlaying = WALL_PLAYERS.some((pl) => !pl.v.paused);
    WALL_PLAYERS.forEach((pl) => {
      try {
        if (anyPlaying) pl.v.pause();
        else pl.v.play().catch(() => {});
      } catch (e) {}
    });
    wallSyncIcons();
  };
  el.wallHoverSound.onchange = async () => {
    S.wallHoverSound = !!el.wallHoverSound.checked;
    if (!S.wallHoverSound) {
      // 关掉悬浮声音：正在因悬浮出声的格子立刻静音
      WALL_PLAYERS.forEach((pl) => {
        if (!pl.pinned) { pl.v.muted = true; pl.hoverSounded = false; }
      });
      if (!WALL_PLAYERS.some((pl) => pl.pinned && !pl.v.muted)) WALL_SOUND_VID = '';
      wallSyncIcons();
    }
    try {
      await post('/api/dlcfg', { wall_hover_sound: S.wallHoverSound });
      toast(S.wallHoverSound ? '已开启：鼠标悬浮格播放声音' : '已关闭：悬浮格不出声（点小喇叭仍可单独开声）');
    } catch (err) { toast('保存失败：' + String(err.message || err)); }
  };
  if (el.wallPush) {
    wallModeSync();
    const setMode = () => {
      const idx = Math.max(0, Math.min(WALL_MODES.length - 1, Number(el.wallPush.value) || 0));
      const m = WALL_MODES[idx];
      if (!m || m === WALL_MODE) return;
      WALL_MODE = m;
      wallModeSync();
      try { localStorage.setItem('dylib_wall_mode', WALL_MODE); } catch (e) {}
      toast(WALL_MODE === 'push' ? '联动·推走：移动 / 缩放时把挡路的周围视频推开'
        : (WALL_MODE === 'magnet' ? '联动·磁吸：移动方向上的播放框被推开，其它方向的自动吸附靠拢'
          : (WALL_MODE === 'pull' ? '联动·收紧：反着来，把周围视频往移动框这边吸、合拢缝隙'
            : (WALL_MODE === 'off' ? '联动·默认：各走各的，播放框可以互相重叠'
              : (WALL_MODE === 'squeeze' ? '联动·挤开：拖到其它视频的交界线自动挤开一条小缝，松手真正插进去、周围重新铺满'
                : '联动·交换：位置都不变，把播放框拖到另一个播放框上松手只交换视频')))));
    };
    el.wallPush.oninput = setMode;
    el.wallPush.onchange = setMode;
  }
  if (el.wallMemSize) {
    el.wallMemSize.checked = !!WALL_MEM_SIZE;
    el.wallMemSize.onchange = () => {
      WALL_MEM_SIZE = !!el.wallMemSize.checked;
      try { localStorage.setItem('dylib_wall_memsize', WALL_MEM_SIZE ? '1' : '0'); } catch (e) {}
      if (!WALL_MEM_SIZE) {
        // 取消勾选：清掉已记住的自定义大小缓存（所有面板），之后再勾选要重新调整才算数
        const done = () => { if (S.mode === 'wall') wallApplyLayout(); };
        wallOp({ action: 'clear_sizes' }).then(done).catch(done);
        toast('已关闭「记住自定义大小」并清除记住的大小缓存，之后重新勾选需要重新调整');
      } else {
        if (S.mode === 'wall') wallApplyLayout();
        toast('已开启「记住自定义大小」：拖四角 / 滚轮放大或缩小视频会记住大小；之后点规则排列，按记忆大小把大的摆中间、小的放外围，其它视频按规则围绕');
      }
    };
  }
  bindWallLib();
  el.pWall.onclick = (e) => { e.stopPropagation(); wallOpenSheet(); };
  el.wallSheetX.onclick = wallSheetClose;
  if (el.wallSheetPick) {
    el.wallSheetPick.addEventListener('click', (e) => {
      const b = e.target.closest('[data-wallpick]');
      if (!b) return;
      WALL_SHEET_VID = b.dataset.wallpick || WALL_SHEET_BASE;
      renderWallSheetPick();
      renderWallSheet();
    });
  }
  el.wallSheetMask.addEventListener('click', (e) => {
    if (e.target === el.wallSheetMask) wallSheetClose();
  });
  el.wallSheetList.addEventListener('click', (e) => {
    const dup = e.target.closest('[data-wdup]');
    if (dup) {
      if (dup.disabled) return;
      wallSheetAddDup(Number(dup.dataset.wdup) || 0);
      return;
    }
    const row = e.target.closest('[data-wpid]');
    if (!row || row.disabled) return;
    wallSheetToggle(Number(row.dataset.wpid) || 0);
  });
  el.wallSheetNew.onclick = () => wallSheetCreate();
  el.wallSheetNewName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); wallSheetCreate(); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.wallSheetMask && !el.wallSheetMask.hidden) {
      e.preventDefault(); e.stopPropagation(); wallSheetClose();
    }
  }, true);
}

(async function boot() {
  bindCfg();
  bindWall();
  bindAuthorListFilter();
  hydrateCaches();          // 刷新前存的列表快照灌回来：后退才能原样铺回（否则重拉第一页、回顶部）
  el.rateTxt.textContent = S.rate === 1 ? '倍速' : S.rate.toFixed(2).replace(/0$/, '') + 'x';
  el.pLoop.classList.toggle('on', S.loop);
  updateVolIcon();
  loadStats();
  loadWatch();              // 侧栏「待更新」角标常驻，不能只在推荐/最新页才拉
  await migrateLocalPatches();   // 旧版轻保存遗留的本地补丁补写进数据库（没有就是空转）
  // 播放页删除要不要确认（服务端配置），进播放页前先取一次；顺带拿「悬浮即播」开关
  api('/api/dlcfg').then((c) => {
    DEL_NO_CONFIRM = !!(c && c.del_no_confirm);
    S.hoverPlay = !(c && c.hover_play === false);
    S.hoverSound = !!(c && c.hover_sound);
    S.wallHoverSound = !(c && c.wall_hover_sound === false);
    if (el.wallHoverSound) el.wallHoverSound.checked = S.wallHoverSound;
  })
    .catch(() => {});
  dyState();  reattachBatch();  const r = readHash();
  if (r && r.mode === 'v') {
    await goMode('rec');
    await openById(r.id);
  } else if (r) {
    if (r.mode === 'search') el.q.value = r.q || '';
    await goMode(r.mode, r);
  } else {
    await goMode('rec');
  }
  // 首次落地结束：之后的变化才开始写历史（刷新这一下不该留下一条「后退」）
  landing = false;
  const h0 = currentHash();
  const k0 = pageKeyOf(h0);
  // 落地这条的 pk 必须等于地址栏（中途 openById 会把地址改到 #/v/id，状态还停在列表页）。
  // stOf 会自己按「这条是不是根条目」决定要不要带 play。
  if (!(history.state && history.state.pk === k0)) {
    history.replaceState(stOf(k0, h0, true), '', h0);
  }
  lastPageKey = k0;
  // 刷新/关标签前把列表快照写下去（savePageState 只在离开页面时存，刷新这一下也得补上）
  window.addEventListener('pagehide', () => {
    savePageState(); saveAuthorsState(); persistCaches();
    try {
      fetch('/api/dy/state?tab=' + encodeURIComponent(PRESENCE_TAB) + '&author=', { keepalive: true })
        .catch(() => {});
    } catch (e) {}
  });
  setInterval(dyState, 30000);
})();

/* 地址栏 → 页面：前进/后退、手动改地址栏、粘贴分享链接都走这里。
   期间 routeFromHistory=true，goMode/openById 里的 syncHash 只对齐地址栏、不再写历史，
   否则「后退」会被自己 push 的那一条顶回去，卡在原地。 */
async function applyRoute() {
  const r = readHash();
  routeFromHistory = true;
  try {
    // 从播放页退到别的页面：先把播放收掉（syncHash 此时不会动地址栏）
    if (S.playing && (!r || r.mode !== 'v')) closePlay();
    if (!r) await goMode('rec');
    else if (r.mode === 'v') await openById(r.id);
    else {
      if (r.mode === 'search') {
        el.q.value = r.q || '';
        el.qClear.hidden = !el.q.value;
      } else if (el.q.value) {
        // 退回非搜索页：搜索框别留着上一个词的残影（列表已经不是搜索结果了）
        el.q.value = '';
        el.qClear.hidden = true;
      }
      await goMode(r.mode, Object.assign({}, r, { nav: 'replace' }));
    }
  } catch (e) {
    console.error('[route]', e);
  } finally {
    routeFromHistory = false;
  }
}

// popstate 与 hashchange 会在前进/后退时**一起**触发，用时间戳去重，别把页面加载两遍
let routeAt = 0;
function onHistoryNav() {
  const now = Date.now();
  if (now - routeAt < 80) return;
  routeAt = now;
  clearTimeout(backTimer);
  // 这次 pop 是不是我们自己发的（关播放页 / settleBack）
  if (NAVQ.pendBack) {
    NAVQ.pendBack = Math.max(0, NAVQ.pendBack - 1);
    if (NAVQ.pendBack) return;                 // 还有更早的回退在路上
    // 期间用户又点了别的（想去的地址已经记下）或排着跳转：直接收尾，
    // 别把「马上就要离开的上一页」再恢复一遍
    if (NAVQ.want || NAVQ.after.length) { settleNav(); return; }
  }
  if (location.hash === currentHash()) { settleNav(); return; }   // 地址栏和当前状态本来就一致
  applyRoute().then(settleNav, settleNav);
}
window.addEventListener('popstate', onHistoryNav);
window.addEventListener('hashchange', onHistoryNav);
