import { animateCollapseBody, animateDynamicCollapseBody, animateCollapseContentSwap, resetCollapseBody, bindCollapsibleCard } from './collapse-ui.js';
import { putProxy, fetchProxySnapshot, closeGroupConnections, patchMode, controller } from './mihomo-api.js';
// ============================================================
// 代理页：参考 zashboard 的代理组 / 节点面板
// 运行时数据来自 mihomo REST API；配置页仍负责编辑 YAML。
// ============================================================
import { h, state, cmdline, shell, parseJsonLoose, parseConfigText, shq, WORKDIR, uiToast, uiLog, note, card, badge, openSheet, openChildSheet, closeSheet, closeSelPop, copyText, onCoreConfigApplied, selectCtl } from './core.js';
import { qrSvg } from './qr.js';
import { POLICY, apiGet as executorApiGet, loadState, saveState, makeThrottledSaver } from './executor.js';

const TEST_URL = 'https://www.gstatic.com/generate_204';
const TEST_TIMEOUT = 5000;
// 批量测速使用较短的单节点超时，并在用户操作期间暂停发起下一个请求，
// 避免任何一个慢节点长期占用内核/执行桥。
const BATCH_TIMEOUT = 2000;
// 批量测速并发度：同时最多有几个节点请求在飞。
// 全量并发（几十路一起发）会把内核和执行桥一起压满，展开/滚动都跟着卡；
// 并发太低又退化成挨个测速。8 是稳的档位，想更激进就调大这个数。
const BATCH_CONCURRENCY = 8;
// 组级测速接口的总预算：内核不支持 / 进程卡住时不能一直挂着，超时就放弃走补测。
// 注意 mihomo.sh 的 api 子命令自身有 8 秒 curl 超时，这里取 7 秒先于它判定，避免竞态。
const GROUP_DELAY_BUDGET = 7000;
// 延迟多久才把胶囊刷成「测速中」。组接口常常不到 1 秒就返回，
// 立刻刷文字会闪一下，所以慢到这个阈值才给反馈。
const PENDING_HINT_MS = 400;
// mihomo 内置策略与配置页的 BUILTIN_POLICIES 保持一致；这些不是普通节点，
// 「隐藏不可用节点」不能把它们误删。

let liveData = null;
let loadedOnce = false;   // 首次 /proxies 往返是否结束（决定要不要画骨架屏）
let deadCountEl = null;   // 「隐藏不可用节点」菜单项上的数量标签（renderShell 创建）
// ⋯ 菜单的收起句柄（renderShell 每轮重建时更新）：菜单按钮挂在跨页常驻的顶栏里，
// 离开代理页 / 重挂 shell 前用它把还开着的菜单收起，摘掉 document 级监听。
let proxyMenuCloser = null;
const proxyNodePrebuildQueue = [];
let proxyNodePrebuildRunning = false;
function queueProxyNodePrebuild(cardEl) {
  if (!cardEl || cardEl._nodePrebuildQueued || cardEl._mountPromise || cardEl.querySelector('.proxy-node-grid')?._nodesBuilt) return;
  cardEl._nodePrebuildQueued = true;
  proxyNodePrebuildQueue.push(cardEl);
  const pump = () => {
    if (proxyNodePrebuildRunning) return;
    const next = proxyNodePrebuildQueue.shift();
    if (!next) return;
    next._nodePrebuildQueued = false;
    if (!next.isConnected || next._mountPromise || next.querySelector('.proxy-node-grid')?._nodesBuilt) { pump(); return; }
    proxyNodePrebuildRunning = true;
    Promise.resolve(next._prepareNodes()).finally(() => {
      proxyNodePrebuildRunning = false;
      pump();
    });
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(pump, { timeout: 1200 });
  else setTimeout(pump, 0);
}
export function closeProxyMenu() {
  if (typeof proxyMenuCloser === 'function') { try { proxyMenuCloser(); } catch (e) { /* 收起失败不阻断 */ } }
}
let providerData = null;
// Server fields are intentionally absent from Mihomo's proxy REST objects. When
// the user opts in, read the already-cached provider YAML and map node names to
// their configured server host (no DNS resolution).
// Keep the address map in memory only; prewarm it from provider files when the
// proxy data is first rendered. Do not persist node addresses in panel state.
let providerServerAddresses = new Map();
let providerProxyConfigs = new Map();
let providerServerLoadPromise = null;
let providerServerLoaded = false;
let providerServerGeneration = 0;
let proxyTabMode = 'proxies';
let proxySearchMode = loadState('proxy-search-mode', 'nodes') === 'groups' ? 'groups' : 'nodes';
let proxySearchValue = '';
let proxySearchRestoreOpen = null;
function matchesProxyNodeSearch(name, raw = proxySearchValue) {
  const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  let matchers;
  try { matchers = tokens.map(token => new RegExp(token, 'i')); }
  catch (_) { return true; }
  return matchers.every(matcher => matcher.test(String(name || '')));
}
let proxyTabCountRefs = null;
let proxyProviderUpdating = false;
const openProviderCards = new Set();
function formatProviderBytes(value) {
  let size = Math.max(0, Number(value) || 0);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${unit ? size.toFixed(size >= 100 ? 0 : size >= 10 ? 1 : 2) : Math.round(size)} ${units[unit]}`;
}
let providerIndexCache = new Map();
// provider（订阅）元数据加载情况。订阅节点往往不在 /proxies 里，只靠
// /providers/proxies 提供；它一失败，节点的协议类型就整片变「未知」。
let providerDiag = { ok: false, count: 0, indexed: 0, error: '' };
let liveError = '';
let loading = false;
let proxyLoadGeneration = 0;
let proxyMutationRev = 0;
const selectingGroups = new Set();
// 展开状态也落盘：浏览器刷新后该展开的组还在。
// 以前这是纯内存态 —— 管理器常驻看不出问题，浏览器一刷新全收起，
// 属于典型的「一边正常一边不正常」。
const savedOpenGroups = loadState('open-groups', []);
const openGroups = new Set((Array.isArray(savedOpenGroups) ? savedOpenGroups : []).map(String).filter(Boolean));
function setOpenGroups(names) {
  openGroups.clear();
  names.forEach(n => openGroups.add(n));
  // 展开/收起是低频操作（一次点击一个），直接写盘；节流只留给延迟那种高频写入
  saveState('open-groups', [...openGroups]);
}
// Session test results are latency samples, including 0 on failure. Never fall back
// to a previous session's positive delay when deciding whether to keep a node.
const nodeLatencyResults = new Map();
let availabilityRaf = 0;

const testing = new Set();
// 组头延迟胶囊测速（点胶囊测当前选中节点）的防重复 key：与「组名+成员名」的
// 普通 testKey 不共用命名空间，避免叶子节点恰好也是组内直属成员时互相踩锁。
function groupHeadTestKey(groupName) { return '\u0000head\u0000' + groupName; }
// 按代理组记录批量测速状态，避免页面因 provider/状态刷新重建按钮后绕过防重复锁。
const batchTestingGroups = new Set();
let allLatencyTesting = false;
let allLatencyDone = 0;
let allLatencyTotal = 0;
let allLatencyGeneration = 0;
const ALL_GROUP_CONCURRENCY = 3; // Limit group API pressure; fallback HTTP uses BATCH_CONCURRENCY.
const ALL_LATENCY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13.5 2.25-9 12h6.75l-.75 7.5 9-12h-6.75l.75-7.5Z"/></svg>';
const ALL_LATENCY_SPINNER = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity=".2"/><path d="M12 3a9 9 0 0 1 9 9"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur=".8s" repeatCount="indefinite"/></path></svg>';
// 组头「当前：A → B」中间那枚小箭头（zashboard 的 ArrowRightCircleIcon 同语义，
// 这里用描边箭头，尺寸跟组头小字对齐，颜色跟着文字走）。
const NOW_LEAF_ARROW_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12h13"/><path d="M12.2 6.2 18 12l-5.8 5.8"/></svg>';
// disconnectOnSwitch：切换节点后断开经该组的旧连接（见 selectNode / closeGroupConnections）。
// 与截图面板保持一致默认开启；其余两项沿用原默认（关闭）。
// twoColumn：zashboard 同款「双列显示代理组」（双排布局）——组卡按左右两列交错排布，
// 展开的组移到列表顶部的整宽槽位显示节点；默认关闭，保持既有单列行为。
// showFinalOutbound：zashboard 同款「显示最终出站」——组头「当前：A」后面再跟
// 「→ 叶子节点」，把 A→B→C 这种嵌套选择链末端真正出网的节点摊开显示。
// 默认开启：这本来就是用户要的「一眼看到最终从哪个节点出去」。
const proxyPrefs = Object.assign({ hideDead: false, showIcons: false, disconnectOnSwitch: true, twoColumn: false, showNodeIP: false, showFinalOutbound: true }, loadState('proxy-prefs', {}));
function saveProxyPrefs() { saveState('proxy-prefs', proxyPrefs); }
// 双排布局下「展开」弹的是一张悬浮在暗底之上的浮层卡，跟单列那种「列表内联
// 展开」完全是两回事——单列展开值得记住（刷新后原样续上，见上面 openGroups
// 的落盘注释），但双排的浮层要是也这么续，用户退出面板/刷新网页后一回到
// 代理页，什么都还没点，浮层就自己弹出来了，不像「记住了状态」，更像卡住
// 了（用户反馈的问题）。所以模块一加载（等价于刷新/重新进面板）如果当前
// 正是双排布局，就把这份展开记录清空：双排布局每次都从收起状态开始，跟
// zashboard 一样——展开是临时的 UI 动作，不是要被记住的偏好。单列模式不受
// 影响，继续保留原有的「刷新后原样恢复」。
if (proxyPrefs.twoColumn && openGroups.size) {
  openGroups.clear();
  saveState('open-groups', []);
}

// (上面整段已移入 js/executor.js)

function batchPath(path) {
  return String(path).replace('&timeout=' + TEST_TIMEOUT, '&timeout=' + BATCH_TIMEOUT);
}

let batchUserActiveUntil = 0;
function markBatchUserActivity(ev) {
  if (ev && ev.target && ev.target.closest && ev.target.closest('.proxy-batch-btn')) return;
  batchUserActiveUntil = Date.now() + 900;
}
function waitForBatchIdle() {
  const wait = Math.max(0, batchUserActiveUntil - Date.now());
  return wait ? new Promise(resolve => setTimeout(resolve, wait)) : Promise.resolve();
}
if (typeof document !== 'undefined') {
  ['pointerdown', 'touchstart', 'wheel', 'scroll'].forEach(type => {
    document.addEventListener(type, markBatchUserActivity, { capture: true, passive: true });
  });
}

// —— 命令执行一律走 executor：超时策略由它按任务性质决定，
// 每次调用都是一次独立的 HTTP 请求，无队列、无轮询。
const apiGet = (path, opts) => executorApiGet(path, opts);


function cfgProxyMap() {
  const m = new Map();
  (Array.isArray(state.cfg && state.cfg.proxies) ? state.cfg.proxies : []).forEach(p => {
    if (p && p.name) m.set(String(p.name), p);
  });
  return m;
}

function normalizeType(value) {
  const s = String(value || '').trim();
  if (!s) return '未知';
  const names = {
    Shadowsocks: 'SS', ShadowsocksR: 'SSR', Vmess: 'VMess', VMess: 'VMess', VLESS: 'VLESS',
    Trojan: 'Trojan', Hysteria: 'HY1', Hysteria2: 'HY2', Tuic: 'TUIC', TUIC: 'TUIC',
    Socks5: 'SOCKS5', SOCKS5: 'SOCKS5', HTTP: 'HTTP', WireGuard: 'WireGuard',
    Selector: '选择', URLTest: '自动测速', Fallback: '故障转移', LoadBalance: '负载均衡', Smart: 'Smart',
    Direct: 'DIRECT', Reject: 'REJECT', Pass: 'PASS', DNS: 'DNS',
    Compatible: 'COMPATIBLE',
  };
  return names[s] || s;
}

// 沿 now 链走到真正出网的那个叶子节点（A→B→C 这种嵌套代理组）。
// 带环检测：配置里出现互相引用时不能把建表卡死。
function nowLeafName(name, dict, pIndex) {
  const seen = new Set();
  let cur = String(name);
  for (let i = 0; i < 16; i++) {
    if (seen.has(cur)) return cur;
    seen.add(cur);
    const node = nodeMeta(cur, dict, pIndex);
    if (!node || !node.now || node.now === node.name) return cur;
    const next = node.now;
    if (!nodeMeta(next, dict, pIndex)) return cur;
    cur = String(next);
  }
  return cur;
}

function historyDelay(apiProxy) {
  const history = Array.isArray(apiProxy?.history) ? apiProxy.history : [];
  const value = Number(history.at(-1)?.delay ?? 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// Mirrors Zashboard helper/isProxyGroup: its exemption also includes built-in
// policy types, not just objects with an `all` array.
const ZASHBOARD_RETAINED_TYPES = new Set([
  'direct', 'reject', 'rejectdrop', 'block', 'compatible', 'pass', 'passrule',
  'rematch', 'dns', 'relay', 'selector', 'fallback', 'urltest', 'smart', 'loadbalance',
]);
function retainedByZashboard(meta) {
  return !!meta && ((Array.isArray(meta.all) && meta.all.length > 0)
    || ZASHBOARD_RETAINED_TYPES.has(String(meta.type || '').toLowerCase()));
}
function latencySample(meta) {
  const history = Array.isArray(meta?.history) ? meta.history : [];
  const last = history.at(-1);
  return { signature: JSON.stringify([last?.time ?? '', last?.delay ?? null]),
    exists: !!last };
}
function latencyIdentity(name, meta) {
  return String(meta?.name || name);
}
function currentNodeDelay(name, meta) {
  const result = nodeLatencyResults.get(latencyIdentity(name, meta));
  if (result) {
    const sample = latencySample(meta);
    // Compare sample identity, never backend timestamps to the browser clock.
    // An unchanged/older snapshot must not resurrect a just-failed node.
    if (!sample.exists || sample.signature === result.before.signature) {
      return result.delay;
    }
  }
  return historyDelay(meta);
}
function recordNodeLatency(name, delay) {
  const dict = liveData?.proxies || {};
  const leaf = nowLeafName(name, dict, providerIndexCache);
  const meta = nodeMeta(leaf, dict, providerIndexCache);
  const value = Number(delay);
  nodeLatencyResults.set(latencyIdentity(leaf, meta), {
    delay: Number.isFinite(value) && value > 0 ? value : 0,
    before: latencySample(meta),
  });
  ++proxyMutationRev; // Reject reads issued before this test result.
  if (loading) softPending = true;
  bumpDataRev();
  scheduleAvailabilitySync();
}
function scheduleAvailabilitySync() {
  if (availabilityRaf || typeof document === 'undefined') return;
  availabilityRaf = requestAnimationFrame(() => {
    availabilityRaf = 0;
    syncProxyAvailability();
  });
}
function syncProxyAvailability() {
  const page = typeof document !== 'undefined' ? document.getElementById('page-proxies') : null;
  if (!page) return;
  const dict = liveData?.proxies || {};
  latencyTableFor(dict, providerIndexCache);
  const groups = [...page.querySelectorAll('.proxy-group-card')];
  groups.forEach(card => syncGroupCardNodes(card.dataset.proxyGroup));
  groups.forEach(card => card.querySelectorAll('.proxy-node').forEach(node => {
    const name = node.dataset.proxyNode;
    const meta = nodeMeta(name, dict, providerIndexCache);
    node.classList.toggle('dead', nodeIsDead(name, meta));
    const pill = node.querySelector('.proxy-latency-tag');
    const delayEl = node.querySelector('.proxy-node-delay');
    if (delayEl && !pill?.classList.contains('is-hidden')
      && !testing.has(card.dataset.proxyGroup + '\u0000' + name)
      && !batchTestingGroups.has(card.dataset.proxyGroup)) {
      setDelay(delayEl, delayValue(name, meta), { fail: nodeIsDead(name, meta) });
    }
  }));
  syncGroupDelayChips();
  groups.forEach(card => paintFinalOutbound(card));
  syncHealthDots(page);
  refreshProxyStats();
}

function hasLatencyResult(name, meta, dict = liveData?.proxies || {}) {
  const target = meta?.now ? nowLeafName(name, dict, providerIndexCache) : String(name);
  const targetMeta = nodeMeta(target, dict, providerIndexCache) || meta;
  return nodeLatencyResults.has(latencyIdentity(target, targetMeta)) || latencySample(targetMeta).exists;
}

function syncHealthDots(page) {
  const dict = liveData?.proxies || {};
  page.querySelectorAll('[data-proxy-health-node]').forEach(dot => {
    const name = dot.dataset.proxyHealthNode;
    const meta = nodeMeta(name, dict, providerIndexCache);
    const delay = delayValue(name, meta);
    const hasResult = hasLatencyResult(name, meta, dict);
    // DIRECT is measurable, but an empty post-reload history is not a failed test.
    const nonNode = isBuiltinProxy(name, meta) && !isDirectProxy(name, meta);
    const unknown = nonNode || !hasResult || !Number.isFinite(delay);
    dot.classList.toggle('is-unknown', unknown);
    dot.classList.toggle('is-fail', !unknown && delay <= 0);
    dot.classList.toggle('is-ok', !unknown && delay > 0);
    const groupCard = dot.closest('.proxy-group-card');
    const selectedName = groupCard ? String(dict[groupCard.dataset.proxyGroup]?.now || '') : '';
    dot.classList.toggle('is-selected', !!selectedName && selectedName === name);
  });
}

// ---------- 组头「当前选中节点延迟」chip ----------
// 默认布局下类型徽章后面跟一枚延迟 chip：值 = 该组 now 链叶子的延迟，与节点
// 胶囊同一口径（currentNodeDelay：本次测速样本优先，否则 API history 末条）。
// 没样本就整枚隐藏（不留空壳）；选中节点不可用显示红色感叹号；测速 / 数据刷新 /
// 换节点后由 syncProxyAvailability 与 paintSelections 各自触发更新。
function syncGroupDelayChip(card) {
  // 单列模式徽章/胶囊跟在组名后，双排模式用第三行 .proxy-group-row-delay 里的
  // 副本——两份胶囊一起同步，显隐交给 CSS 按模式切换。
  const tags = card ? [...card.querySelectorAll(':scope > .proxy-group-head .proxy-group-delaytag')] : [];
  if (!tags.length) return;
  const name = card.dataset.proxyGroup;
  // 胶囊本身就是测速入口（点它测当前选中节点，展开/收起都能点，与节点卡
  // 同款交互）：测速途中别被周期性的数据刷新顶掉「测速中」的转圈态。
  if (testing.has(groupHeadTestKey(name))) return;
  const dict = liveData?.proxies || {};
  const current = dict[name];
  // 没有选中节点就没得可显示；有选中节点时胶囊常显——未测速是闪电、
  // 不可用是红叹号、有样本是分层着色的数字，全部与单节点卡片同口径同样式。
  const leaf = current && current.now ? nowLeafName(name, dict, providerIndexCache) : null;
  const meta = leaf ? nodeMeta(leaf, dict, providerIndexCache) : null;
  const canTest = !!leaf && isProxySpeedTestable(leaf, meta);
  tags.forEach(tag => {
    const inner = tag.querySelector('.proxy-node-delay');
    if (!current || !current.now) { tag.hidden = true; return; }
    tag.hidden = false;
    tag.disabled = !canTest;
    tag.title = !canTest ? '' : '点击测速当前选中节点';
    if (inner) setDelay(inner, currentNodeDelay(leaf, meta), { fail: nodeIsDead(leaf, meta) });
  });
}
function syncGroupDelayChips() {
  const page = typeof document !== 'undefined' ? document.getElementById('page-proxies') : null;
  if (!page) return;
  page.querySelectorAll('.proxy-group-card').forEach(syncGroupDelayChip);
}

// ---------- 组头「最终出站」（zashboard「显示最终出站」） ----------
// 组头第二行是「当前：A」；A 自己还是代理组时，再跟「→ 叶子」把 A→B→C 这条
// 选择链末端真正出网的节点摊开。叶子口径与延迟胶囊完全一致（nowLeafName）。
// now 本身就是叶子时整段隐藏，避免「当前：香港 01 → 香港 01」这种重复信息。
function paintFinalOutbound(card, dict) {
  const row = card && card.querySelector(':scope > .proxy-group-head > .proxy-group-now');
  // 注意：最终出站段现在嵌在滚动用的 .proxy-group-now-text 里（与「当前」同名段
  // 同住一个 clip，保证永远单行），所以这里不能再用 :scope > 直接子选择器。
  const box = row && row.querySelector('.proxy-group-now-leaf');
  if (!box) return;
  const map = dict && typeof dict === 'object' ? dict : (liveData?.proxies || {});
  const name = card.dataset.proxyGroup;
  const node = map[name];
  const cur = node && node.now ? String(node.now) : '';
  const leaf = cur ? String(nowLeafName(name, map, providerIndexCache)) : '';
  const show = !!proxyPrefs.showFinalOutbound && !!cur && !!leaf && leaf !== cur;
  const value = show ? leaf : '';
  const changed = box._leaf !== value;
  box.hidden = !show;
  // 悬停看整条链：窄屏/双排下文字会被省略号截断，title 里始终是完整路径
  if (cur) {
    const path = nowChainNames(name, map);
    if (path[path.length - 1] !== leaf) path.push(leaf);
    row.title = path.join(' → ');
  } else {
    row.title = '';
  }
  if (!changed) return;   // 叶子没变：不重写文本、不重量宽度（这里被高频调用）
  box._leaf = value;
  const txt = box.querySelector('.proxy-group-now-leaf-text');
  if (txt) txt.textContent = value;
  // 多了一段 / 少了一段，整段的宽度变了：按新内容重测跑马灯
  refreshNowMarquee(row.querySelector(':scope > .proxy-group-now-clip'));
}

// 全局模式的组卡集合跟着 GLOBAL 的选择链走：在 GLOBAL 卡片里改选了另一个组，
// 链上会多出 / 少掉一张组卡。
//
// 两条硬约束（都是「展开的卡片一切换节点就闪」的根因，别再改回去）：
//   1) 判断「集合有没有变」必须按 **集合**，不能按 DOM 顺序比：
//      双排布局把卡片交错分进左右两列，展开的那张还被搬进了页尾的浮层容器，
//      DOM 顺序永远不等于链序 —— 按顺序比会让每一次选中变化（哪怕只是换个
//      叶子节点）都判成「变了」→ 整页重绘 → 浮层里的卡片重建一次 = 肉眼可见的一闪。
//   2) 集合真的变了也**不整页重绘**：只补缺、只摘多余的卡片，其余卡片连同
//      它们已挂载的节点、滚动位置、展开态原样复用，然后按链序把 DOM 挪回位置。
//      整页重绘会把浮层卡从浮层里摘出来再塞回去，同样会闪一下。
function syncGlobalChainCards(page) {
  if (!page || proxyMode() !== 'global') return;
  const groups = liveGroups(liveData);
  if (!groups.length) return;
  const order = groups.map(g => g.name);
  const want = new Set(order);
  const dict = (liveData && liveData.proxies) || {};
  const modal = page.querySelector(':scope > .proxy-modal');
  const modalCard = modal ? modal.querySelector('.proxy-group-card') : null;
  const cards = new Map();
  page.querySelectorAll('.proxy-group-card').forEach(c => {
    if (c.dataset.proxyGroup) cards.set(c.dataset.proxyGroup, c);
  });
  if (cards.size === want.size && order.every(n => cards.has(n))) return;

  // 1) 摘掉已经不在链上的卡片；摘的要是浮层里那张，浮层一起收掉
  let closedOpenCard = false;
  cards.forEach((card, name) => {
    if (want.has(name)) return;
    if (card === modalCard) closedOpenCard = true;
    if (card._dualMarker && card._dualMarker.isConnected) card._dualMarker.remove();
    card.remove();
    cards.delete(name);
  });
  // 展开记录跟着集合走：离开链的组不该继续记着「展开」（单列内联展开同理）
  const stillOpen = [...openGroups].filter(n => want.has(n));
  if (stillOpen.length !== openGroups.size) setOpenGroups(stillOpen);
  if (closedOpenCard && modal) { modal.hidden = true; syncProxyModalLock(modal); }

  // 2) 补上链上新增的组卡（懒挂载：收起的组只建组头，展开时才建节点）
  order.forEach(name => {
    if (cards.has(name)) return;
    const group = groups.find(g => g.name === name);
    if (group) cards.set(name, groupCard(group, dict, providerIndexCache));
  });

  // 3) 按链序摆放：只挪已有 DOM（浮层里那张挪的是它留在列里的占位），不重建
  const body = page.querySelector('.proxy-groups');
  if (!body) return;
  const cols = body.classList.contains('dual') ? body.querySelector('.proxy-groups-cols') : null;
  const slots = order.map(name => {
    const card = cards.get(name);
    if (!card) return null;
    return (card === modalCard && card._dualMarker && card._dualMarker.isConnected)
      ? card._dualMarker : card;
  }).filter(Boolean);
  if (cols && cols.children.length >= 2) {
    const [colA, colB] = cols.children;
    slots.forEach((el, i) => (i % 2 ? colB : colA).append(el));
  } else {
    slots.forEach(el => body.append(el));
  }
}

// ---------------------------------------------------------------
// 全局延迟表（照 zashboard 的 latencyMap 思路）
//
// 以前每张卡片各自解析一次 history，还要自己顺着 now 链找叶子；几百个节点
// 时同一批节点被重复解析上百遍。改成建一张覆盖全部节点的表：一趟 O(节点数)
// 建好，之后卡片/排序/筛选/计数都 O(1) 查表，延迟口径也只有这一个来源。
//
// 表是内存态的，随 API 数据和本次测速样本一起重建，不读取跨会话正延迟缓存。
// ---------------------------------------------------------------
let latencyTable = new Map();       // 节点名 → 延迟（查不到就不放进表里）
let latencyTableRev = -1;           // 建表时所依据的数据代数（-1 = 还没建过）
// 数据代数：liveData 或 provider 索引一变就 +1，作为表是否需要重建的唯一依据。
let dataRev = 0;
function bumpDataRev() { dataRev++; }
function latencyTableFor(dict, pIndex) {
  if (latencyTableRev === dataRev) return latencyTable;
  latencyTableRev = dataRev;
  buildMetaIndex(dict, pIndex);
  const t = new Map();
  // 遍历 metaIndex 而不是只遍历 dict：订阅节点通常不在 /proxies 里，
  // 只按 dict 建表会让它们的延迟永远查不到（卡片只剩闪电图标）。
  // metaIndex 已同时收录 /proxies 与 provider 两种来源、两种名字写法。
  metaIndex.forEach((_v, name) => {
    // 代理组的延迟 = 它当前选中叶子节点的延迟（与 zashboard 一致）
    const leaf = nowLeafName(name, dict, pIndex);
    const n = currentNodeDelay(leaf, nodeMeta(leaf, dict, pIndex));
    if (n != null) t.set(name, n);
  });
  latencyTable = t;
  return t;
}
function tableDelay(name) {
  const v = latencyTable.get(name);
  if (Number.isFinite(v) && v > 0) return v;
  // 延迟表的键来自 /proxies（纯名字），卡片拿到的可能是带 provider 前缀的写法
  const bare = bareNodeName(name);
  if (bare) {
    const b = latencyTable.get(bare);
    if (Number.isFinite(b) && b > 0) return b;
  }
  return null;
}

// Display, filtering and statistics use this same current latency sample.
function delayValue(name, apiProxy) {
  if (apiProxy?.now) {
    const dict = liveData?.proxies || {};
    const leaf = nowLeafName(name, dict, providerIndexCache);
    return currentNodeDelay(leaf, nodeMeta(leaf, dict, providerIndexCache) || apiProxy);
  }
  return currentNodeDelay(name, apiProxy);
}

// 与 zashboard 默认设置一致：低于 400ms 绿色，400–799ms 黄色，800ms 及以上红色。
function latencyClass(n) {
  if (!Number.isFinite(Number(n)) || Number(n) <= 0) return '';
  if (Number(n) < 400) return 'proxy-delay-low';
  if (Number(n) < 800) return 'proxy-delay-medium';
  return 'proxy-delay-high';
}
// 延迟胶囊的三态，与 zashboard 的 LatencyTag 对齐：
//   数值（按阈值着色）/ 测速中（跳动三个点）/ 空（闪电，未测速）/ 失败（叹号）
// 胶囊只有 40px 宽，所以这里不再写「未测速」「N ms」这类长文本。
// 按「代理组 + 节点名」在当前 DOM 里现找延迟胶囊。
//
// 测速期间页面可能整体重绘（切页、provider 数据补齐都会重建卡片），
// 手里那个 delayEl 会变成已从文档摘下的孤儿节点：结果写进去看不见，
// 用户看到的就是「点了没反应 / 测速失败」。写回前一律先现找一次。
// 用 dataset 逐个比对而不是拼选择器，节点名里的引号、斜杠都不会破坏匹配。
function liveNodeEl(groupName, nodeName) {
  const page = typeof document !== 'undefined' ? document.getElementById('page-proxies') : null;
  if (!page) return null;
  const cards = page.querySelectorAll('.proxy-group-card');
  for (const card of cards) {
    if (card.dataset.proxyGroup !== groupName) continue;
    const nodes = card.querySelectorAll('.proxy-node');
    for (const node of nodes) {
      if (node.dataset.proxyNode === nodeName) return node;
    }
  }
  return null;
}

function liveDelayEl(groupName, nodeName) {
  const node = liveNodeEl(groupName, nodeName);
  return node ? node.querySelector('.proxy-node-delay') : null;
}

function livePillEl(groupName, nodeName) {
  const node = liveNodeEl(groupName, nodeName);
  return node ? node.querySelector('.proxy-latency-tag') : null;
}

function setDelay(el, n, opts = {}) {
  el.classList.remove('proxy-delay-low', 'proxy-delay-medium', 'proxy-delay-high',
    'is-loading', 'is-empty', 'is-fail', 'is-hidden');
  if (opts.hidden) { el.textContent = ''; return; }
  if (opts.loading) { el.classList.add('is-loading'); el.textContent = ''; return; }
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) {
    el.classList.add(opts.fail ? 'is-fail' : 'is-empty');
    el.textContent = opts.fail ? '!' : '';
    return;
  }
  const cls = latencyClass(v);
  if (cls) el.classList.add(cls);
  el.textContent = String(Math.round(v));
}

// /providers/proxies 返回的是 provider → proxies 数组；provider 节点通常不在
// state.cfg.proxies 里，因此这里补一份运行时节点元数据，用于协议类型和 provider 测速接口。
function providerProxyMap(obj) {
  const index = new Map();
  const providers = obj && obj.providers && typeof obj.providers === 'object' ? obj.providers : {};
  Object.entries(providers).forEach(([providerName, provider]) => {
    const raw = provider && provider.proxies;
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
    list.forEach(proxy => {
      if (!proxy || !proxy.name) return;
      const p = Object.assign({}, proxy, { _providerName: String(providerName) });
      const name = String(proxy.name);
      index.set(name, p);
      index.set(String(providerName) + '/' + name, p);
    });
  });
  return index;
}

// 全量 /providers/proxies 取不到时的降级路径：按配置里声明的订阅逐个拉。
// 单次响应只含一个订阅的节点，体积比全量小一个量级，CGI 桥更容易扛住；
// 就算某个订阅单独失败，其余订阅的节点类型仍然正常，不会整片变「未知」。
async function loadProvidersOneByOne() {
  const cfg = state.cfg || {};
  const names = Object.keys(cfg['proxy-providers'] || {});
  if (!names.length) return null;
  const merged = { providers: {} };
  let bytes = 0;
  for (const n of names) {
    let r = null, j = null;
    // 单个订阅也重试一次：一次偶发的桥超时不该让整页缺类型
    for (let i = 0; i < 2 && !j; i++) {
      try {
        r = await apiGet('/providers/proxies/' + encodeURIComponent(n), { big: true, trim: true });
        j = parseJsonLoose(r && r.stdout);
      } catch (e) { j = null; }
    }
    const pr = j && j.proxies;
    if (pr && (Array.isArray(pr) || typeof pr === 'object')) {
      merged.providers[n] = j;
      bytes += ((r && r.stdout) || '').length;
    }
  }
  if (!Object.keys(merged.providers).length) return null;
  merged._bytes = bytes;
  return merged;
}

// 去掉「provider名/」前缀后的裸名字（"免流订阅/香港 01" → "香港 01"）
function bareNodeName(name) {
  const s = String(name);
  const i = s.indexOf('/');
  return i > 0 ? s.slice(i + 1) : '';
}

// 优先用 /proxies 的完整运行时对象；provider API 作为 provider 节点的补充。
//
// 为什么还要按裸名字回退：代理组的 all / now 里有时是「provider名/节点名」的
// 形式，而 /proxies 的键是纯节点名。两边写法对不上时 dict[name] 直接落空，
// 节点类型就退成「未知」—— provider 元数据再一缺失就整片未知。
// provider 索引已同时存两种键，这里主要补 /proxies 这一侧。
// 名字 → 运行时对象的统一索引（同时收录「原名」与「去掉 provider 前缀后的裸名」）。
//
// 为什么需要：订阅节点在组里常写成「provider名/节点名」，而 /proxies 与
// provider 接口的键写法不统一。逐个试匹配既慢又容易漏，这里一次性建索引，
// 之后所有查询都是 O(1)，且两种写法都能命中。
let metaIndex = new Map();
let metaIndexRev = -1;
function buildMetaIndex(dict, pIndex) {
  if (metaIndexRev === dataRev) return;
  metaIndexRev = dataRev;
  const m = new Map();
  const put = (key, v) => {
    if (!v) return;
    if (!m.has(key)) m.set(key, v);
    const bare = bareNodeName(key);
    if (bare && !m.has(bare)) m.set(bare, v);
  };
  if (dict) Object.keys(dict).forEach(k => put(k, dict[k]));
  if (pIndex && pIndex.size) pIndex.forEach((v, k) => put(k, v));
  metaIndex = m;
}

function nodeMeta(name, dict, pIndex) {
  if (dict && dict[name]) return dict[name];
  if (pIndex && pIndex.get(name)) return pIndex.get(name);
  const bare = bareNodeName(name);
  if (bare) {
    if (dict && dict[bare]) return dict[bare];
    if (pIndex && pIndex.get(bare)) return pIndex.get(bare);
  }
  buildMetaIndex(dict, pIndex);
  return metaIndex.get(name) || (bare ? metaIndex.get(bare) : null) || null;
}

function proxyType(name, apiProxy, cfgMap, pIndex) {
  if (apiProxy && Array.isArray(apiProxy.all)) return '代理组';
  let p = apiProxy || (pIndex && pIndex.get(name));
  // provider 索引的键有「简名」和「provider/简名」两种写法，直接按简名查不到时
  // 再扫一遍后缀匹配：订阅节点的协议类型靠这条路兜回来，否则一律显示「未知」。
  if ((!p || !p.type) && pIndex && pIndex.size) {
    const suffix = '/' + String(name);
    for (const [k, v] of pIndex) {
      if (v && v.type && (k === name || k.endsWith(suffix))) { p = v; break; }
    }
  }
  return normalizeType((p && p.type) || (cfgMap.get(name) && cfgMap.get(name).type));
}

// 当前运行模式（小写）。status 来自内核 /configs，读不到时退回配置里的 mode。
function proxyMode() {
  return String(state.status?.mode || state.cfg?.mode || 'rule').toLowerCase();
}

// 从 name 出发的「当前选择链」（与 zashboard 的 getProxyGroupChains 同口径）：
// 只要 now 指向的还是一枚代理组（有 all 数组）就继续往下走，直到末端叶子节点。
// 链里只会有代理组，最后一个元素是「倒数第二跳」——叶子本身不在链上。
// 带环检测与长度上限：配置里互相引用时不能把渲染卡死。
const MAX_NOW_CHAIN = 16;
function nowChainNames(name, dict) {
  const names = [];
  const seen = new Set();
  let cur = String(name || '');
  while (cur && !seen.has(cur) && names.length < MAX_NOW_CHAIN) {
    const node = dict && dict[cur];
    if (!node || typeof node !== 'object') break;
    seen.add(cur);
    names.push(cur);
    const next = node.now ? String(node.now) : '';
    if (!next || next === cur) break;
    const nextNode = dict[next];
    if (!nextNode || !Array.isArray(nextNode.all)) break;   // 下一跳是叶子节点：链到此为止
    cur = next;
  }
  return names;
}

function liveGroups(obj) {
  const dict = obj && obj.proxies && typeof obj.proxies === 'object' ? obj.proxies : {};
  const cfgMap = cfgProxyMap();
  const groups = [];
  Object.entries(dict).forEach(([name, p]) => {
    if (!p || !Array.isArray(p.all)) return;
    groups.push({
      name,
      type: normalizeType(p.type),
      now: p.now || '',
      all: p.all.filter(x => x != null).map(String),
      api: p,
      live: true,
      cfg: null,
      cfgMap,
    });
  });
  // 有些旧内核/异常响应不会把代理组的 all 返回出来，用配置作可用的降级列表。
  if (!groups.length) {
    const raw = Array.isArray(state.cfg && state.cfg['proxy-groups']) ? state.cfg['proxy-groups'] : [];
    raw.forEach(g => {
      if (!g || !g.name) return;
      const all = [];
      (Array.isArray(g.proxies) ? g.proxies : []).forEach(x => { if (x != null) all.push(String(x)); });
      groups.push({ name: String(g.name), type: normalizeType(g.type), now: '', all, api: null, live: false, cfg: g, cfgMap });
    });
  }
  // 运行时 /proxies 对象的键顺序不是用户配置顺序；先按 config.proxy-groups，
  // 再把 API 额外返回的内置组放在末尾。
  const order = new Map();
  const cfgGroups = Array.isArray(state.cfg && state.cfg['proxy-groups']) ? state.cfg['proxy-groups'] : [];
  cfgGroups.forEach((g, i) => { if (g && g.name != null) order.set(String(g.name), i); });
  // 全局模式的可见组 = GLOBAL 自己的那条选择链：GLOBAL → 它当前选中的代理组 →
  // 那个组当前选中的代理组……（zashboard 的 getProxyGroupChains(GLOBAL) 同款）。
  // mihomo 的 GLOBAL 组 all 里既有全部节点也有全部代理组：在 GLOBAL 卡片里选中
  // 某个组之后，必须把这个组自己的卡片也摆出来，否则它的成员无处可选——表现
  // 就是「全局模式里选了个组，却看不到这个组」。
  const mode = proxyMode();
  if (mode === 'global') {
    const chain = nowChainNames('GLOBAL', dict);
    const byName = new Map(groups.map(g => [g.name, g]));
    const chained = chain.map(n => byName.get(n)).filter(Boolean);
    // 链序即渲染序（GLOBAL 在最前，后面是被选中的组），不能再按配置顺序重排，
    // 否则「当前在走的链路」会被打散成一堆不相干的卡片。
    if (chained.length) return chained;
    // 配置预览等拿不到 GLOBAL 运行态时，退回「只显示 GLOBAL」。
    return groups.filter(g => g.name === 'GLOBAL');
  }
  const visibleGroups = groups.filter(g => (mode === 'rule' || mode === 'direct') ? g.name !== 'GLOBAL' : true);
  return visibleGroups.sort((a, b) => {
    const ai = order.has(a.name) ? order.get(a.name) : Number.MAX_SAFE_INTEGER;
    const bi = order.has(b.name) ? order.get(b.name) : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });
}

function renderShell(el) {
  // 顶栏那三个按钮跨页常驻：重挂 shell 前先收起上一轮可能还开着的 ⋯ 菜单，
  // 摘掉它挂在 document 上的 pointerdown/keydown 监听。
  closeProxyMenu();
  el.innerHTML = '';
  // 「显示图标 / 隐藏不可用节点」等筛选收进一个 ⋯ 按钮：点按钮弹出可勾选菜单
  //（形态参考截图：单按钮 + 打勾的选项列表），再加「双列代理组」「切换节点断开连接」。
  // ⋯ 菜单与「测速所有节点」「节点匹配诊断」三个按钮挂在顶栏（appbar）的
  // 专用容器 #appbarProxyActions 里，仅停留在代理页时显示（app.js showPage 控制）。
  deadCountEl = h('span', { class: 'badge proxy-filter-count', text: '0', hidden: true });
  const menuWrap = h('div', { class: 'proxy-menu-wrap' });
  const menu = h('div', { class: 'proxy-menu', role: 'menu', hidden: true });
  let menuCloseTimer = 0;
  let menuClosing = false;
  // 三枚按钮统一用 icon-btn 外观：与全局三键（源码/设置/主题）同尺寸同底色，
  // 它们在导航栏第一行紧挨着排，尺寸不一致会一眼看出高矮不齐。
  const menuBtn = h('button', {
    class: 'icon-btn proxy-menu-btn', type: 'button', title: '显示选项',
    'aria-label': '显示选项', 'aria-haspopup': 'true', 'aria-expanded': 'false',
    html: '<svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.65"/><circle cx="8" cy="8" r="1.65"/><circle cx="13" cy="8" r="1.65"/></svg>',
  });
  // 诊断按钮与配置源码弹窗里的一致（btn sm circle + 脉搏图标）：代理页的
  // 诊断内容仍是节点匹配诊断（showMetaDiag），只是入口从「点统计行」换成
  // 这个明摆着的按钮，放在 ⋯ 菜单按钮左边。
  const testAllBtn = h('button', {
    type: 'button', class: 'icon-btn proxy-test-all-btn',
    title: '测速所有节点', 'aria-label': '测速所有节点',
    html: ALL_LATENCY_ICON, onclick: () => testAllNodes(),
  });
  const diagBtn = h('button', {
    class: 'icon-btn proxy-diag-btn', title: '节点匹配诊断', 'aria-label': '节点匹配诊断',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l2 7 4-14 2 7h6"/></svg>',
    onclick: () => showMetaDiag(),
  });
  const onDocDown = (ev) => { if (!menu.hidden && !menuWrap.contains(ev.target)) closeMenu(); };
  const onDocKey = (ev) => {
    if (ev.key === 'Escape' && !menu.hidden) { closeMenu(); menuBtn.focus(); }
  };
  function closeMenu() {
    if (menu.hidden || menuClosing) return;
    menuBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDocDown, true);
    document.removeEventListener('keydown', onDocKey, true);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce) { menu.hidden = true; return; }
    menuClosing = true;
    menu.classList.remove('is-opening');
    menu.classList.add('is-closing');
    const finish = () => {
      clearTimeout(menuCloseTimer); menuCloseTimer = 0;
      menu.removeEventListener('animationend', finish);
      menu._menuFinishClose = null;
      menu.classList.remove('is-closing');
      menu.hidden = true;
      menuClosing = false;
    };
    menu._menuFinishClose = finish;
    menu.addEventListener('animationend', finish);
    menuCloseTimer = setTimeout(finish, 300);
  }
  function openMenu() {
    clearTimeout(menuCloseTimer); menuCloseTimer = 0;
    if (menu._menuFinishClose) menu.removeEventListener('animationend', menu._menuFinishClose);
    menu._menuFinishClose = null;
    menuClosing = false;
    menu.hidden = false;
    menu.classList.remove('is-closing', 'is-opening');
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      menu.classList.add('is-opening');
      menu.addEventListener('animationend', () => menu.classList.remove('is-opening'), { once: true });
    }
    menuBtn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDocDown, true);
    document.addEventListener('keydown', onDocKey, true);
  }
  // 三个功能按钮挂在顶栏容器里，容器跨页面常驻：切到别的页时按钮被隐藏但 DOM 还在，
  // 菜单若仍开着，document 上的 pointerdown/keydown 监听就永远摘不掉。所以离开代理页
  // 时由 app.js 调 closeProxyMenu() 就地收起（句柄即上面赋值的 proxyMenuCloser）。
  proxyMenuCloser = closeMenu;
  menuBtn.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu()));
  const CHECK_SVG = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.4l3.3 3.3L13 4.9"/></svg>';
  const addMenuItem = (key, label, trailing, onChange) => {
    const check = h('span', { class: 'proxy-menu-check', html: CHECK_SVG });
    const item = h('button', { class: 'proxy-menu-item', type: 'button', role: 'menuitemcheckbox' },
      h('span', { class: 'proxy-menu-label', text: label }), trailing || null, check);
    const sync = () => {
      const on = !!proxyPrefs[key];
      item.classList.toggle('on', on);
      item.setAttribute('aria-checked', on ? 'true' : 'false');
      check.hidden = !on;
    };
    // 点选不关菜单：可以连续勾/取消多项，再点 ⋯ 或菜单外任意处才收起。
    item.addEventListener('click', () => {
      proxyPrefs[key] = !proxyPrefs[key];
      saveProxyPrefs();
      sync();
      if (onChange) onChange();
    });
    sync();
    menu.append(item);
  };
  // 菜单顺序：显示图标 → 双列代理组 → 按提供商分组 → 显示最终出站 →
  // 隐藏不可用节点 → 切换节点断开连接 → 显示节点 IP 与端口。
  addMenuItem('showIcons', '显示图标', null, () => renderProxyData(el));
  // 双列代理组：zashboard 同款「双列显示代理组」。组卡按左右两列交错排布，
  // 展开的组进居中浮层（zashboard 移动端 modal 同款），收起后原位放回。
  // 从单列切到双列时同理清掉展开记录（见模块顶部注释）：单列的「内联展开」
  // 和双列的「弹浮层」不是一回事，切过去不该让浮层凭空弹出来。
  addMenuItem('twoColumn', '双列代理组', null, () => {
    if (proxyPrefs.twoColumn && openGroups.size) { openGroups.clear(); saveState('open-groups', []); }
    renderProxyData(el);
  });
  addMenuItem('groupByProvider', '按提供商分组', null, () => renderProxyData(el));
  // zashboard 同款「显示最终出站」：组头「当前：A」后面再跟「→ 叶子节点」，
  // 组里套组时一眼看出真正从哪个节点出去。
  addMenuItem('showFinalOutbound', '显示最终出站', null, () => renderProxyData(el));
  // 不可用节点数挂在「隐藏不可用节点」项上：勾上后被筛掉多少节点一眼可见。
  // 始终统计全部展示组，跨组/别名按既有节点身份去重。
  addMenuItem('hideDead', '隐藏不可用节点', deadCountEl, () => renderProxyData(el));
  addMenuItem('disconnectOnSwitch', '切换节点断开连接', null, null);
  addMenuItem('showNodeIP', '显示节点 IP 与端口', null, () => {
    // 立即切换显示状态；地址文件后台刷新完后再补齐实际地址。
    renderProxyData(el);
    if (proxyPrefs.showNodeIP) {
      void loadProviderServerAddresses(true).then(() => {
        if (el.isConnected && proxyPrefs.showNodeIP) renderProxyData(el);
      }).catch(() => {});
    }
  });
  menuWrap.append(menuBtn, menu);
  // 三个功能按钮不再占页面工具栏，统一挂到顶栏的代理页专用容器；
  // 容器由 app.js showPage 按当前页控制显隐（仅代理页可见）。
  // 顶栏容器缺失时（异常 DOM）退回页面工具栏右侧，功能不丢。
  const slot = typeof document !== 'undefined' ? document.getElementById('appbarProxyActions') : null;
  const toolbar = h('div', { class: 'proxy-toolbar' }, h('div', { class: 'proxy-summary' }));
  if (slot) {
    slot.innerHTML = '';
    // ⋯ 功能菜单与全部测速按钮下移到代理控制栏红圈位置；顶栏只留诊断入口。
    slot.append(diagBtn);
  } else {
    toolbar.append(h('div', { class: 'proxy-toolbar-right' }, menuWrap, diagBtn, testAllBtn));
  }
  // 顶部概览卡（延迟分布）在组列表之前：先给一眼总体健康度，再逐组挑节点。
  const overview = h('div', { id: 'proxies-overview' },
    h('div', { class: 'po-head' },
      h('div', { class: 'po-title', text: '代理组' }),
      h('div', { class: 'po-count', text: '正在读取…' })),
    h('div', { class: 'po-bar' }),
    h('div', { class: 'po-legend' }));
  // Zashboard 风格代理控制栏：分组/提供商视图、模式、即时搜索与批量操作。
  const controls = h('div', { class: 'proxy-controls' });
  const views = h('div', { class: 'proxy-view-tabs' });
  const groupsTab = h('button', { type: 'button', class: proxyTabMode === 'proxies' ? 'is-active' : '' });
  const providersTab = h('button', { type: 'button', class: proxyTabMode === 'providers' ? 'is-active' : '' });
  const groupsCount = h('span', { class: 'proxy-tab-count' });
  const providersCount = h('span', { class: 'proxy-tab-count' });
  groupsTab.append(document.createTextNode('代理 '), groupsCount);
  providersTab.append(document.createTextNode('代理提供商 '), providersCount);
  proxyTabCountRefs = { groupsCount, providersCount, groupsTab, providersTab };
  views.append(groupsTab, providersTab);
  views.dataset.activeTab = proxyTabMode;
  const actions = h('div', { class: 'proxy-control-actions' });
  const availableModes = state.cfg && (state.cfg['mode-list'] || state.cfg.modes);
  const rawModes = Array.isArray(availableModes) && availableModes.length ? availableModes : ['rule', 'global', 'direct'];
  const modeNames = { rule: '规则', global: '全局', direct: '直连' };
  const modeOptions = rawModes.map(value => {
    const key = String(value).toLowerCase();
    return [key, modeNames[key] || String(value)];
  });
  const mode = selectCtl(modeOptions, String(state.status?.mode || state.cfg?.mode || 'rule').toLowerCase(), { title: '运行模式' });
  mode.classList.add('proxy-mode-select');
  mode.setAttribute('aria-label', '运行模式');
  mode.addEventListener('change', async () => {
    const nextMode = mode.value.toLowerCase();
    try {
      await patchMode(nextMode);
      // Runtime mode changes are applied through the controller API only; do not mutate
      // the saved YAML/config model, which represents the user's persistent config.
      if (state.status) state.status.mode = nextMode;
      window.dispatchEvent(new Event('mihomo-mode-changed'));
      void refreshProxyDataSoft();
      uiToast(`代理模式已切换为${modeNames[nextMode] || nextMode}`);
    } catch (e) {
      mode.value = String(state.status?.mode || state.cfg?.mode || 'rule').toLowerCase();
      uiToast('切换模式失败：' + (e.message || e));
    }
  });
  const searchMode = h('button', { type: 'button', class: 'zconn-search-icon proxy-search-mode', title: '切换组/节点搜索', 'aria-label': '切换组/节点搜索' });
  const search = h('input', { type: 'search', class: 'proxy-search zconn-search', placeholder: '搜索代理组 | Regex', 'aria-label': '搜索代理组或节点' });
  const searchBox = h('div', { class: 'zconn-search-box proxy-search-box' }, searchMode, search);
  const syncSearchControls = () => {
    searchMode.innerHTML = proxySearchMode === 'groups'
      ? '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="8" height="7" rx="1"/><rect x="13" y="4" width="8" height="7" rx="1"/><rect x="3" y="13" width="8" height="7" rx="1"/><rect x="13" y="13" width="8" height="7" rx="1"/></svg>'
      : '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg>';
    search.placeholder = (proxySearchMode === 'groups' ? '搜索代理组' : '搜索节点') + ' | Regex';
    searchMode.title = proxySearchMode === 'groups' ? '当前搜索代理组；点击改为搜索节点' : '当前搜索节点；点击改为搜索代理组';
  };
  syncSearchControls();
  searchMode.addEventListener('click', () => {
    proxySearchMode = proxySearchMode === 'groups' ? 'nodes' : 'groups';
    saveState('proxy-search-mode', proxySearchMode);
    syncSearchControls(); applySearch();
  });
  const applySearch = () => {
    const keyword = search.value.trim();
    const tokens = keyword ? keyword.split(/\\s+/) : [];
    let matchers = null;
    try { matchers = tokens.length ? tokens.map(token => new RegExp(token, 'i')) : []; }
    catch (_) { matchers = null; }
    proxySearchValue = search.value;
    const searchingNodes = proxyTabMode === 'proxies' && proxySearchMode === 'nodes' && !!keyword;
    if (searchingNodes && proxySearchRestoreOpen === null) proxySearchRestoreOpen = [...openGroups];
    if (!searchingNodes && proxySearchRestoreOpen !== null) {
      openGroups.clear();
      proxySearchRestoreOpen.forEach(name => openGroups.add(name));
      proxySearchRestoreOpen = null;
      renderProxyData(el);
      requestAnimationFrame(applySearch);
      return;
    }
    const body = el.querySelector('.proxy-groups');
    if (!body) return;
    // Zashboard 的搜索按空白拆成多个正则词条，所有词条都需命中；无效正则时不启用过滤。
    const matches = text => !keyword || !matchers || matchers.every(matcher => matcher.test(String(text || '')));
    body.querySelectorAll('.proxy-provider-card').forEach(provider => {
      const title = provider.dataset.proxyProviderName || provider.querySelector('.proxy-provider-title')?.textContent || '';
      if (proxySearchMode === 'groups') {
        provider.querySelectorAll('.proxy-node').forEach(node => { node.hidden = false; });
        provider.hidden = !matches(title);
        const meta = provider.querySelector('.proxy-provider-meta');
        if (meta?.dataset.defaultText) meta.textContent = meta.dataset.defaultText;
        return;
      }
      const nodes = [...provider.querySelectorAll('.proxy-node:not(.is-skeleton)')];
      const matchingNodes = nodes.filter(node => matches(node.dataset.proxyNode || node.textContent || ''));
      nodes.forEach(node => { node.hidden = !!keyword && !matches(node.dataset.proxyNode || node.textContent || ''); });
      provider.hidden = !!keyword && matchingNodes.length === 0;
      const meta = provider.querySelector('.proxy-provider-meta');
      if (meta) {
        if (!meta.dataset.defaultText) meta.dataset.defaultText = meta.textContent;
        const type = meta.dataset.defaultText.split(' · ')[0];
        meta.textContent = keyword ? `${type} · ${matchingNodes.length}/${nodes.length} 个节点` : meta.dataset.defaultText;
      }
    });
    const groupCards = [...body.querySelectorAll('.proxy-group-card')];
    groupCards.forEach(group => {
      const title = group.querySelector('.proxy-group-name')?.textContent || '';
      const nodes = [...group.querySelectorAll('.proxy-node:not(.is-skeleton)')];
      if (proxySearchMode === 'groups') {
        group.hidden = !matches(title);
        return;
      }
      const sourceNames = Array.isArray(group._proxyGroup?.all) ? group._proxyGroup.all : nodes.map(node => node.dataset.proxyNode || node.textContent || '');
      const matchingNames = sourceNames.filter(name => matches(name));
      nodes.forEach(node => { node.hidden = !matches(node.dataset.proxyNode || node.textContent || ''); });
      group.hidden = !!keyword && matchingNames.length === 0;
    });
  };
  search.addEventListener('input', applySearch);
  const toggleAll = h('button', { type: 'button', class: 'proxy-control-icon proxy-toggle-all', html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>', title: '展开/收起全部', 'aria-label': '展开/收起全部代理组' });
  toggleAll.addEventListener('click', () => {
    const groups = liveGroups(liveData);
    const shouldOpen = groups.some(g => !openGroups.has(g.name));
    openGroups.clear();
    if (shouldOpen) groups.forEach(g => openGroups.add(g.name));
    saveState('open-groups', [...openGroups]);
    renderProxyData(el);
  });
  const updateAll = h('button', { type: 'button', class: 'proxy-control-icon proxy-update-all', html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9a7 7 0 0 1 11.7-2L20 12M4 12l2.7 5a7 7 0 0 0 11.7-2"/></svg>', title: '更新全部代理提供商', 'aria-label': '更新全部代理提供商', hidden: true });
  updateAll.addEventListener('click', async () => {
    if (proxyProviderUpdating) return;
    proxyProviderUpdating = true; updateAll.classList.add('is-loading');
    try {
      const response = await controller.request('GET', '/providers/proxies');
      const providers = response?.providers || {};
      const names = Object.entries(providers).filter(([key, p]) => (p?.vehicleType || '') !== 'Compatible' && String(p?.name || key) !== 'default').map(([key, p]) => String(p?.name || key));
      await Promise.allSettled(names.map(name => controller.request('PUT', '/providers/proxies/' + encodeURIComponent(name), undefined, { timeout: 75000 })));
      invalidateProviderServerAddresses();
      await loadProviderServerAddresses(true);
      await refreshProxyDataSoft();
      uiToast(`已提交 ${names.length} 个代理提供商更新`);
    } catch (e) { uiToast('更新代理提供商失败：' + (e.message || e)); }
    finally { proxyProviderUpdating = false; updateAll.classList.remove('is-loading'); }
  });
  actions.append(mode, searchBox, menuWrap, updateAll, toggleAll, testAllBtn);
  controls.append(views, actions);
  el.append(toolbar, controls, h('div', { class: 'proxy-groups' }));
  const switchTab = async tab => {
    proxyTabMode = tab;
    groupsTab.classList.toggle('is-active', tab === 'proxies');
    providersTab.classList.toggle('is-active', tab === 'providers');
    views.dataset.activeTab = tab;
    updateAll.hidden = tab !== 'providers';
    menuWrap.hidden = false;
    testAllBtn.hidden = tab === 'providers';
    toggleAll.hidden = tab === 'providers';
    if (tab === 'providers' && proxyPrefs.showNodeIP) await loadProviderServerAddresses();
    renderProxyData(el);
    applySearch();
  };
  groupsTab.addEventListener('click', () => switchTab('proxies'));
  providersTab.addEventListener('click', () => switchTab('providers'));
  updateAll.hidden = proxyTabMode !== 'providers';
  menuWrap.hidden = false;
  testAllBtn.hidden = proxyTabMode === 'providers';
  toggleAll.hidden = proxyTabMode === 'providers';
  syncAllLatencyButtons();
}

// 延迟分布概览卡已由 Zashboard 风格控制栏取代。
function paintProxyOverview() { return; }
function scheduleProxyOverviewPaint() { /* overview card removed */ }
/* legacy overview renderer
function _paintProxyOverview(el) {
  const root = (el || document.getElementById('page-proxies'));
  const card = root && root.querySelector && root.querySelector('#proxies-overview');
  if (!card) return;
  const groups = liveGroups(liveData);
  const dist = proxyDelayDistribution(groups, (liveData && liveData.proxies) || {});
  const bar = card.querySelector('.po-bar');
  const count = card.querySelector('.po-count');
  const title = card.querySelector('.po-title');
  const legend = card.querySelector('.po-legend');
  const measured = dist.fast + dist.mid + dist.slow + dist.timeout;
  if (title) {
    // 标题取第一个有当前选中的组（与 zashboard 的「当前生效的组」同一口径）；
    // 拿不到运行时就退回静态文案，不留空白。
    const active = groups.find(g => g.now) || groups[0];
    title.textContent = active ? active.name : '代理组';
  }
  if (count) count.textContent = dist.total ? `${dist.total} 个节点` : '暂无节点';
  if (bar) {
    bar.innerHTML = '';
    // 比例按「已测速」为分母算：未测速的节点不参与分档，混进分母会让条永远不满
    const denom = Math.max(1, measured);
    [['g', dist.fast], ['o', dist.mid], ['r', dist.slow], ['t', dist.timeout]].forEach(([cls, n]) => {
      if (!n) return;
      const seg = document.createElement('div');
      seg.className = `po-bar-seg ${cls}`;
      seg.style.width = (n / denom * 100).toFixed(2) + '%';
      bar.append(seg);
    });
  }
  if (legend) {
    legend.innerHTML = '';
    [['g', '低延迟', dist.fast], ['o', '中延迟', dist.mid], ['r', '高延迟', dist.slow], ['t', '超时', dist.timeout]]
      .forEach(([cls, label, n]) => {
        const s = document.createElement('span');
        s.append(Object.assign(document.createElement('i'), { className: `po-dot ${cls}` }));
        s.append(document.createTextNode(`${label} ${n}`));
        legend.append(s);
      });
    if (dist.unknown) {
      const s = document.createElement('span');
      s.append(Object.assign(document.createElement('i'), { className: 'po-dot t' }));
      s.append(document.createTextNode(`未测速 ${dist.unknown}`));
      legend.append(s);
    }
  }
}
// 延迟是异步变的（测速完成 / 状态心跳带回新 history）：节流后重画概览条，
// 不必整页重建（重建会丢展开态与滚动位置）。
function scheduleProxyOverviewPaint() {
  if (overviewTimer) return;
  overviewTimer = setTimeout(() => {
    overviewTimer = 0;
    if (typeof document !== 'undefined') paintProxyOverview(document.getElementById('page-proxies'));
  }, 300);
}
*/

// 占位卡片：只在首次读取期间出现，结构刻意做轻（收起的组本来也不建节点卡）
function skeletonGroup(nodeCount) {
  const grid = h('div', { class: 'proxy-node-grid' });
  for (let i = 0; i < nodeCount; i++) {
    grid.append(h('div', { class: 'proxy-node is-skeleton' },
      h('i', { class: 'sk sk-line' }),
      h('i', { class: 'sk sk-foot' })));
  }
  const c = card();
  c.classList.add('proxy-group-card', 'is-skeleton');
  c.append(
    h('div', { class: 'proxy-group-head' },
      h('div', { class: 'proxy-group-head-sk' },
        h('i', { class: 'sk sk-title' }), h('i', { class: 'sk sk-sub' }))),
    h('div', { class: 'proxy-node-body' }, grid));
  return c;
}

// ---------- 双排布局（zashboard 同款「双列显示代理组」） ----------
// 组卡按序左右两列交错排布；展开就在卡片原位展开（节点网格在窄列内单列排布），
// 不做任何搬运——列内顺序、滚动位置、懒挂载进度全部保持原样。
function appendDualScaffold(body) {
  body.classList.add('dual');
  const cols = h('div', { class: 'proxy-groups-cols' },
    h('div', { class: 'proxy-col' }), h('div', { class: 'proxy-col' }));
  body.append(cols);
  return cols;
}

// ---------- 双排布局的展开浮层（zashboard 移动端 modal 同款） ----------
// 双排里点组不在列内原地撑开：整张组卡移进居中的暗底浮层（宽 = 视口 − 两侧留白），
// 点暗底或卡内收起钮关闭并原位放回——交互与 ⋯ 菜单一致（点外面即收）。
// 浮层挂在 #page-proxies 内部：页面级查询（延迟同步 / 选中同步 / 批量测速 /
// paintSelections）照旧覆盖浮层里那张卡，不需要第二套同步逻辑。
function ensureProxyModal(pageEl) {
  let modal = pageEl.querySelector(':scope > .proxy-modal');
  if (!modal) {
    const host = h('div', { class: 'proxy-modal-body' });
    modal = h('div', { class: 'proxy-modal', hidden: true }, host);
    modal.addEventListener('click', ev => {
      if (ev.target !== modal) return;                      // 只认暗底本身
      const card = host.querySelector('.proxy-group-card');
      if (card && card._toggleOpen) card._toggleOpen();     // 点暗底 = 收起该组
    });
    pageEl.append(modal);
  }
  return modal;
}

// 浮层开着时锁住背景页滚动（暗底铺满视口，手势不该再滚后面的列表）。
// 根因排查：原来只给 html/body 切 overflow:hidden——这步本身不会把
// scrollTop 归零，只是冻结在原处；但顶栏 .appbar 是 position:sticky，
// sticky 的「贴顶」是靠它所在的滚动容器正在滚动来维持的。html 一旦变成
// overflow:hidden（不再是「正在滚动」的容器），sticky 直接退化成按文档流
// 原位摆放——而这时 scrollTop 还冻结在用户之前往下滚的那个值上，于是顶栏
// 的视口坐标变成「文档流原位 − 冻结的 scrollTop」，往上飞出屏幕，看起来
// 就是导航栏整个消失了（只要用户是在列表往下滚过一段之后再展开组，必现）。
// 用 Playwright 在真实 Chromium 里量过：scrollY=300 时点开组卡，
// .appbar 的 getBoundingClientRect().top 直接变成 -300。
// 修法：锁的时候把顶栏显式钉成 position:fixed（不再依赖 sticky 的滚动容器
// 判定），钉的位置/宽度量的是它锁之前的真实像素位置，不会因为居中最大宽度
// 布局而跑版；同时给 #pages 补一段等于顶栏高度的 marginTop 占住它让出的
// 文档流空间，背后内容的视觉位置分毫不差。关闭时原样拆除。
function syncProxyModalLock(modal) {
  const shouldLock = !!modal && !modal.hidden;
  const html = document.documentElement;
  const appbar = document.getElementById('appbar');
  const pages = document.getElementById('pages');
  const isLocked = html.classList.contains('proxy-modal-open');
  if (shouldLock && !isLocked) {
    if (appbar) {
      const rect = appbar.getBoundingClientRect();
      appbar.style.position = 'fixed';
      appbar.style.top = '0';
      appbar.style.left = `${rect.left}px`;
      appbar.style.width = `${rect.width}px`;
      if (pages) pages.style.marginTop = `${rect.height}px`;
    }
    html.classList.add('proxy-modal-open');
  } else if (!shouldLock && isLocked) {
    html.classList.remove('proxy-modal-open');
    if (appbar) {
      appbar.style.position = '';
      appbar.style.top = '';
      appbar.style.left = '';
      appbar.style.width = '';
    }
    if (pages) pages.style.marginTop = '';
  }
}

function moveCardToModal(card, pageEl) {
  if (!card || !pageEl) return;
  const modal = ensureProxyModal(pageEl);
  // A different nested group can be opened while the previous modal card is FLIPing
  // back to its placeholder. Cancel that return before adding the new modal card;
  // otherwise the old animation's finish callback hides the modal over the new card.
  if (modal._dualReturnCard) cancelDualCardReturn(modal, true);
  const host = modal.querySelector('.proxy-modal-body');
  if (card.parentElement !== host) {
    // 占位元素记住列内原位置，关闭时原位放回。占位高度量的是「收起态」
    // 紧凑卡的高度（量之前临时把节点区藏起来，量完立刻还原，同一拍内
    // 完成，不会闪）——这样卡片搬进浮层后，原来的位置留一个一样高的
    // 空当，下面的卡片不会跟着「补位」网上挤；跟 zashboard 一样，展开
    // 只是盖一层浮层，身后的两列列表位置纹丝不动。
    if (!card._dualMarker || !card._dualMarker.isConnected) {
      const bodyEl = card.querySelector(':scope > .proxy-node-body');
      const prevHidden = bodyEl ? bodyEl.hidden : null;
      const wasOpen = card.classList.contains('is-open');
      if (bodyEl) bodyEl.hidden = true;
      // Measure the actual compact layout box, not its visual bounding box: long-press
      // :active scaling can shrink getBoundingClientRect(), leaving a short placeholder.
      // Also remove is-open while measuring because the compact column hides the batch
      // button for closed cards; the placeholder must match that exact closed height.
      card.classList.remove('is-open');
      const collapsedHeight = card.offsetHeight;
      if (wasOpen) card.classList.add('is-open');
      if (bodyEl) bodyEl.hidden = prevHidden;
      card._dualMarker = h('div', {
        class: 'proxy-col-placeholder',
        style: collapsedHeight > 0 ? `height:${collapsedHeight}px` : '',
      });
      card.before(card._dualMarker);
    }
    host.append(card);
  }
  modal.hidden = false;
  syncProxyModalLock(modal);
  // 窄列搬进整宽浮层后卡片变宽了：「当前节点」之前按窄列宽度量过的跑马灯
  // 状态要重新量一次，否则哪怕名字在浮层里已经放得下，还会一直跑马灯滚动。
  refreshCardNowMarquee(card);
}

// 双列模式收起时，按 zashboard PanelReveal 思路将浮层卡片 FLIP 回原位占位框，
// 背景暗层同步淡出；动画结束后才把真实卡片放回列中并解锁页面滚动。
function animateDualCardReturn(card, modal, afterFinish) {
  const marker = card && card._dualMarker;
  if (!card || !modal || !marker?.isConnected) return false;
  const reduce = card.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (reduce || typeof card.animate !== 'function') {
    forceHideProxyNodeBody(card.querySelector('.proxy-node-body'));
    marker.replaceWith(card); card._dualMarker = null;
    refreshCardNowMarquee(card);
    modal.hidden = !modal.querySelector('.proxy-modal-body .proxy-group-card');
    syncProxyModalLock(modal);
    afterFinish?.();
    return true;
  }
  const from = card.getBoundingClientRect(), to = marker.getBoundingClientRect();
  if (!from.width || !from.height || !to.width || !to.height) return false;
  const saved = {};
  for (const prop of ['position', 'top', 'left', 'width', 'height', 'margin', 'zIndex', 'transformOrigin', 'willChange']) saved[prop] = card.style[prop];
  const rev = (modal._dualReturnRev || 0) + 1;
  modal._dualReturnRev = rev;
  modal._dualReturnCard = card;
  card.style.position = 'fixed'; card.style.top = `${from.top}px`; card.style.left = `${from.left}px`;
  card.style.width = `${from.width}px`; card.style.height = `${from.height}px`; card.style.margin = '0';
  card.style.zIndex = '301'; card.style.transformOrigin = 'top left'; card.style.willChange = 'transform';
  card._dualReturnSaved = saved;
  const sx = to.width / from.width, sy = to.height / from.height;
  const hasOtherModalCard = modal.querySelectorAll('.proxy-modal-body .proxy-group-card').length > 1;
  let cardAnim, modalAnim;
  const finish = () => {
    if (modal._dualReturnRev !== rev) return;
    try { cardAnim?.cancel(); modalAnim?.cancel(); } catch (_) {}
    forceHideProxyNodeBody(card.querySelector('.proxy-node-body'));
    for (const prop of Object.keys(saved)) card.style[prop] = saved[prop];
    card._dualReturnSaved = null; card._dualReturnAnimation = null;
    marker.replaceWith(card); card._dualMarker = null;
    refreshCardNowMarquee(card);
    modal._dualReturnCard = null; modal._dualReturnAnimation = null;
    // A nested group may have been moved into the same modal during this FLIP.
    // Only hide the overlay once the host is actually empty.
    modal.hidden = !modal.querySelector('.proxy-modal-body .proxy-group-card');
    syncProxyModalLock(modal);
    afterFinish?.();
  };
  try {
    cardAnim = card.animate([
      { transform: 'translate3d(0,0,0) scale(1,1)', borderRadius: getComputedStyle(card).borderRadius },
      { transform: `translate3d(${to.left - from.left}px,${to.top - from.top}px,0) scale(${sx},${sy})`, borderRadius: '18px' },
    ], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' });
    if (!hasOtherModalCard) modalAnim = modal.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease-out', fill: 'both' });
    card._dualReturnAnimation = cardAnim;
    modal._dualReturnAnimation = modalAnim;
    cardAnim.onfinish = finish;
  } catch (_) { finish(); }
  return true;
}

function cancelDualCardReturn(modal, keepOpen = false) {
  const card = modal && modal._dualReturnCard;
  if (!card) return;
  modal._dualReturnRev = (modal._dualReturnRev || 0) + 1;
  try { modal._dualReturnAnimation?.cancel(); card._dualReturnAnimation?.cancel(); } catch (_) {}
  const saved = card._dualReturnSaved;
  if (saved) for (const prop of Object.keys(saved)) card.style[prop] = saved[prop];
  card._dualReturnSaved = null; card._dualReturnAnimation = null;
  modal._dualReturnCard = null; modal._dualReturnAnimation = null;
  const marker = card._dualMarker;
  if (marker?.isConnected) { marker.replaceWith(card); card._dualMarker = null; }
  if (!keepOpen || !openGroups.has(card.dataset.proxyGroup)) forceHideProxyNodeBody(card.querySelector('.proxy-node-body'));
  modal.hidden = !keepOpen;
  syncProxyModalLock(modal);
}

function forceHideProxyNodeBody(body) {
  if (body) resetCollapseBody(body, false);
}

// 浮层里的卡全部原位放回；空了就把暗底收掉
function dismissProxyModalCards() {
  const pageEl = document.getElementById('page-proxies');
  const modal = pageEl && pageEl.querySelector(':scope > .proxy-modal');
  if (!modal) return;
  cancelDualCardReturn(modal);
  [...modal.querySelectorAll('.proxy-group-card')].forEach(card => {
    const marker = card._dualMarker;
    if (marker && marker.isConnected) { marker.replaceWith(card); card._dualMarker = null; }
    else card.remove();   // 标记随旧 body 一起被销毁：这张卡已是弃件
    // 放回窄列后卡片变窄了，同样要重新量一次跑马灯状态（浮层里量出的「不用滚」
    // 回到窄列可能又装不下了，反之亦然）。
    refreshCardNowMarquee(card);
  });
  modal.hidden = true;
  syncProxyModalLock(modal);
}

// 离开代理页：浮层关闭且清掉展开态——再进来是干净的两列紧凑列表（zashboard 行为）
export function closeProxyModal() {
  const pageEl = document.getElementById('page-proxies');
  const modal = pageEl && pageEl.querySelector(':scope > .proxy-modal');
  if (!modal) return;
  cancelDualCardReturn(modal);
  [...modal.querySelectorAll('.proxy-group-card')].forEach(card => {
    const marker = card._dualMarker;
    if (marker && marker.isConnected) { marker.replaceWith(card); card._dualMarker = null; }
    else if (card.closest('.proxy-modal-body')) card.remove();
    refreshCardNowMarquee(card);
    const body = card.querySelector('.proxy-node-body');
    if (body) resetCollapseBody(body, false);
    card.classList.remove('is-open');
  });
  if (openGroups.size) setOpenGroups([]);
  modal.hidden = true;
  syncProxyModalLock(modal);
}

// 会自动改选节点的代理组类型（内核侧 type）。测速会触发它们重新挑选节点，
// 前端必须回读一次，否则「选中态」一直停在旧值上。
const AUTO_SELECT_TYPES = new Set(['url-test', 'urltest', 'fallback']);
function groupAutoSelects(group) {
  return AUTO_SELECT_TYPES.has(speedTestGroupType(group));
}

// 测速后回读一次 /proxies，把内核改过的 now（选中节点）刷新到卡片上。
//
// 为什么需要：URLTest / Fallback 这类组在测速时会重新挑选节点，内核侧的 now
// 已经变了；但前端只是把延迟写回胶囊，不会重拉列表，于是「选中蓝框」还停在
// 测速前的那个节点上 —— 表现就是「测完不回退到第一个节点，重进/刷新才对」。
//
// 只拉 /proxies（不拉 provider），一次请求；失败就静默放弃，不影响已显示的延迟。
let selectionRefreshing = false;
// 采纳新的 /proxies 数据：同 PID 合并，不同 PID 整体替换。
//
// 合并是「一测速节点类型就全变未知」的根治点。回读时如果只拿到不完整响应
// （大响应超时被截断、CGI 回传不全等），parseJsonLoose 的修复逻辑仍会解析
// 出一个 proxies 字段存在但键不全的对象；整体替换就会把完整的 liveData 冲掉，
// 于是绝大多数节点查不到元数据 —— 表现就是整片「未知」。
// 一次刷新/回读只该让数据变新，绝不该让数据变少。
//
// 但合并有个前提：新旧数据来自同一个内核进程。配置替换 + 重启后，旧出站
// 在新内核里根本不存在，合并会让它们永远留在列表里（「上传/恢复配置后
// 出站不刷新」）；新配置出站不到旧一半时还会被数量守卫整批拒收。所以用
// state.status.pid 识别内核进程：PID 变了（带外重启且配置被换掉），旧数据
// 整体作废，直接采纳、不合并。PID 取不到时退回原来的合并逻辑。
// 只用 pid、不用 uptime 推启动时刻：etime 只有 1 秒精度，epoch-up 会在相邻
// 两次轮询间抖动 ±1，用它判断会把同进程误判成新进程、丢掉截断保护。
let adoptedPid = '';
function currentKernelPid() {
  const st = state.status || {};
  return String(st.pid || '');
}
function adoptProxyData(j) {
  const next = j && j.proxies;
  if (!next || typeof next !== 'object') return false;      // 明显不可用，不采纳
  const pid = currentKernelPid();
  const freshBoot = pid !== '' && pid !== adoptedPid;
  if (freshBoot && adoptedPid) nodeLatencyResults.clear();
  const prev = liveData && liveData.proxies;
  const prevCount = prev ? Object.keys(prev).length : 0;
  const nextCount = Object.keys(next).length;
  if (!freshBoot && prevCount && nextCount < prevCount * 0.5) {
    // 新数据节点数不到旧数据的一半：这次回读不可信，宁可不动。
    // 选中态会稍晚对齐，但至少不会把整页信息搞坏。
    return false;
  }
  if (prev && !freshBoot) {
    const merged = Object.assign({}, prev);
    Object.keys(next).forEach(k => { merged[k] = next[k]; });
    liveData = Object.assign({}, j, { proxies: merged });
  } else {
    liveData = j;
  }
  if (pid) adoptedPid = pid;
  return true;
}

function scheduleCoreAppliedRefresh(page) {
  const generation = ++coreAppliedRefreshGeneration;
  let attempts = 0;
  clearTimeout(coreAppliedRefreshTimer);
  const refreshWhenRunning = () => {
    if (generation !== coreAppliedRefreshGeneration || !page?.isConnected) return;
    if (!page._proxyMounted) renderProxyPage(page);
    // The restart acknowledgement and the status poll can race. Wait for the
    // authoritative running state before issuing Zashboard-style reloadAll.
    if (coreIsStopped()) {
      if (attempts++ < 16 && inStartGrace()) coreAppliedRefreshTimer = setTimeout(refreshWhenRunning, 500);
      return;
    }
    coreAppliedRefreshTimer = 0;
    refreshProxyDataSoft(true);
    // The controller can accept /proxies before startup URL-test/history work has
    // settled. Re-read the snapshot three more times over the next few seconds;
    // this is not an active latency test and lets the core's own history reach the UI.
    let followups = 0;
    const refreshSettledSnapshot = () => {
      if (generation !== coreAppliedRefreshGeneration || !page?.isConnected) return;
      refreshProxyDataSoft(true);
      if (++followups < 3) coreAppliedRefreshTimer = setTimeout(refreshSettledSnapshot, 2500);
      else coreAppliedRefreshTimer = 0;
    };
    coreAppliedRefreshTimer = setTimeout(refreshSettledSnapshot, 2500);
  };
  coreAppliedRefreshTimer = setTimeout(refreshWhenRunning, 500);
}

// 内核配置已生效（保存后重启 / 热重载 / 服务重启）：旧运行数据整体作废。
// liveData 置空后，下次采纳必然走整体替换分支，陈旧出站不会再被合并回来。
// 如果人就在代理页上，原地重挂骨架并重拉；加载途中收到失效则由 loadProxyData
// 尾部的 revision 检查补排一次加载，页面不会停在空列表上。
export function invalidateProxyData() {
  ++allLatencyGeneration;
  ++proxyLoadGeneration;
  loading = false;
  softPending = false;
  liveData = null;
  nodeLatencyResults.clear();
  providerData = null;
  providerIndexCache = new Map();
  invalidateProviderServerAddresses();
  providerDiag = { ok: false, count: 0, indexed: 0, error: '' };
  liveError = '';
  ++proxyMutationRev;
  bumpDataRev();
  // 配置生效几乎总伴随内核进程重启（保存后重启 / 服务重启），新核的
  // external-controller 从进程拉起到开始监听有一小段空窗（实机几百毫秒～数秒）。
  // 不开启动宽限的话，空窗里的这次重拉会直接落到红字错误态且不再重试——
  // 这正是「重载内核后代理页的节点没有立即刷新出来」的根因。宽限只延长不缩短
  // （总开关启动流程可能已给了更长的 30 秒），期间 loadProxyData 静默轮询等就绪。
  markCoreStarting(20000);
  if (typeof document === 'undefined') return;
  const el = document.getElementById('page-proxies');
  if (el && el.isConnected) {
    // Keep a page-level dirty marker until a fresh /proxies response is accepted.
    // Navigation may reuse the cached DOM while the lifecycle refresh is still in flight.
    el._proxyNeedsRefresh = true;
    el._proxyMounted = false;
    renderProxyPage(el);
    // Re-enter the proxy page loader even if its previous mount was interrupted.
    // Wait for the restarted controller to be available before the one full reload.
    scheduleCoreAppliedRefresh(el);
  }
}
onCoreConfigApplied(invalidateProxyData);

// 软刷新：不清缓存、不拆页面、不挂骨架。数据在后台重拉，两路都回来后
// 只做一次原地替换；刷新期间旧内容原样保留，用户看不到「整页闪一下」。
// 用于启动成功后补拉内核刚就绪时才有的延迟历史 / 选中项 / 可用性。
let softPending = false;
let coreAppliedRefreshTimer = 0;
let coreAppliedRefreshGeneration = 0;
export function refreshProxyDataSoft(forceLatest = false) {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('page-proxies');
  if (!el || !el._proxyMounted || !el.isConnected) return;   // 没打开过代理页：下次进入自然会拉新数据
  if (forceLatest) {
    // Latest-request-wins, like Zashboard: do not let a stale request from before
    // a restart block the fresh parallel proxies/providers fetch.
    ++proxyLoadGeneration;
    loading = false;
    softPending = false;
  } else if (loading) { softPending = true; return; }
  // A lifecycle-confirmed refresh should follow the same full-render path as
  // entering the proxies page; suppressing its first paint can leave the old
  // provider tab empty while a slow /providers request is in flight.
  loadProxyData(el, true, !forceLatest);
}

async function refreshSelectionAfterTest() {
  const el = typeof document !== 'undefined' ? document.getElementById('page-proxies') : null;
  if (!el || !el.isConnected || selectionRefreshing) return;
  selectionRefreshing = true;
  const revision = proxyMutationRev;
  try {
    // 必须带 big：/proxies 在订阅节点多时能到几 MB，默认 8 秒超时会被打断，
    // 拿回截断数据（这正是「测完速类型全变未知」的直接触发条件）。
    const r = await apiGet('/proxies', { big: true });
    const j = parseJsonLoose(r && r.stdout);
    if (revision !== proxyMutationRev || !adoptProxyData(j)) return;
    bumpDataRev();
    // Preserve existing cards, lazy-mount tasks and scroll geometry after latency tests.
    if (el.isConnected) { paintSelections(); syncProxyAvailability(); }
  } catch (e) {
    // 回读失败无所谓：延迟已经写回，只是选中态等下次进页面再对齐
  } finally {
    selectionRefreshing = false;
  }
}

// 代理页的三处「一眼可见」统计，统一从这里出：
//   1) 顶部导航栏副标题：代理组 N · 节点 M
//   2) 「隐藏不可用节点」开关上的数字标签：当前不可用的节点数
//   3) 工具栏统计行的状态提示（延迟来源 / 类型未知 / 配置预览 / 暂无代理组）
// 口径只有这一份：测速、切页、provider 更新后三处不会互相打架。
function proxyStats(groups, dict, pIndex) {
  groups = groups || liveGroups(liveData);
  dict = dict || ((liveData && liveData.proxies) || {});
  pIndex = pIndex || providerIndexCache;
  latencyTableFor(dict, pIndex);
  const live = !!(liveData && liveData.proxies);
  const allNodes = new Set(groups.flatMap(g => g.all));
  if (!groups.length) {
    // 首次读取还没回来 / 配置里确实没有代理组：统计行只说这件事
    return { groups: 0, nodes: allNodes.size, dead: 0, live, ready: false,
      hints: [loadedOnce ? '暂无代理组' : '正在读取代理列表…'] };
  }
  // 不可用节点数与 Zashboard 保留规则及当前测速样本共用同一判定，
  // 但不受开关状态影响 —— 开关关着时也要能看出有多少节点不可用。
  let dead = 0;
  allNodes.forEach(n => { if (nodeUnavailable(n, nodeMeta(n, dict, pIndex))) dead++; });
  const hints = [];
  if (!live) hints.push('当前为配置预览');
  else if (allNodes.size) {
    // 诊断用：内核 /proxies 里带延迟历史的节点数。浏览器刷新后一片「未测速」
    // 时，看这里就能分清是内核没给 history，还是前端没读到。
    let withHistory = 0;
    allNodes.forEach(n => {
      const meta = nodeMeta(n, dict, pIndex);
      if (latencySample(meta).exists || nodeLatencyResults.has(latencyIdentity(n, meta))) withHistory++;
    });
    if (!withHistory) hints.push('内核暂无延迟历史，点 ⚡ 测速');
    // 协议类型显示「未知」的根因：运行时数据里查不到这个节点。
    // 常见原因是 provider 元数据没拉到，或节点名带「provider名/」前缀对不上。
    let noMeta = 0;
    // 提供商元数据（providerData）还没读回来时，订阅节点查不到类型是正常的，不能报成「未知」；
    // 等提供商数据到位后再统计，避免进页面的瞬间闪出「N 个节点无运行时数据」。
    if (providerData) {
      allNodes.forEach(n => { if (!nodeMeta(n, dict, pIndex)) noMeta++; });
      if (noMeta) hints.push(`${noMeta} 个节点无运行时数据（类型未知）`);
    }
  }
  return { groups: groups.length, nodes: allNodes.size, dead, live, ready: true, hints };
}

// Count all displayed groups at all times, independent of which test was clicked.
function hiddenNodeCountStats(groups, dict, pIndex) {
  if (!Number(state.status?.running) || !liveData?.proxies) return null;
  groups = groups || liveGroups(liveData);
  dict = dict || liveData.proxies;
  pIndex = pIndex || providerIndexCache;
  latencyTableFor(dict, pIndex);
  const hidden = new Set();
  groups.forEach(item => item.all.forEach(name => {
    const meta = nodeMeta(name, dict, pIndex);
    if (nodeUnavailable(name, meta)) hidden.add(latencyIdentity(name, meta));
  }));
  return { name: '', scope: 'all', dead: hidden.size };
}

// 延迟分布统计（代理页顶部概览卡用）：把当前展示组里的节点按各自最新延迟分档。
// 口径与节点卡上的延迟标签完全一致（共用 nodeMeta / currentNodeDelay），
// 所以概览条上「低延迟 N 个」与下面节点卡上的绿色数字一定对得上。
// 未测速（无 history、也没有本会话结果）单独一档：它不是「超时」，混进去会误导。
export function proxyDelayDistribution(groups, dict, pIndex) {
  groups = groups || liveGroups(liveData);
  dict = dict || ((liveData && liveData.proxies) || {});
  pIndex = pIndex || providerIndexCache;
  latencyTableFor(dict, pIndex);
  const seen = new Set();
  const dist = { fast: 0, mid: 0, slow: 0, timeout: 0, unknown: 0, total: 0 };
  groups.forEach(g => g.all.forEach(name => {
    const key = String(name);
    if (seen.has(key)) return;      // 跨组去重：一个节点只算一次
    seen.add(key);
    const meta = nodeMeta(name, dict, pIndex);
    const d = currentNodeDelay(name, meta);
    dist.total++;
    if (!Number.isFinite(d)) dist.unknown++;
    else if (d < 0) dist.timeout++;
    else if (d < 100) dist.fast++;
    else if (d <= 300) dist.mid++;
    else dist.slow++;
  }));
  return dist;
}

function proxySubtitleText(stats, subscriptions = 0) {
  return stats.ready
    ? `代理组 ${stats.groups} · 节点 ${stats.nodes} · 订阅 ${subscriptions}`
    : `代理组 · 节点 · 订阅 ${subscriptions}`;
}

function proxySummaryText(stats) {
  // 统计行不再重复导航栏里的组数 / 节点数：这里只留需要解释的状态。
  // 诊断入口已经是工具栏里的圆形按钮，没有状态提示时保持空白，
  // 不再显示会被误认为诊断入口的旧提示文字。
  return stats.hints.length ? stats.hints.join(' · ') : '';
}

// 把统计结果写到导航栏副标题、筛选开关的数字标签和工具栏统计行。
// 渲染时调一次；测速后卡片增减（可用性变了）再调一次。
function refreshProxyStats(groups, dict, pIndex) {
  if (typeof document === 'undefined') return;
  // 概览条与统计行同一个数据源（liveGroups + 节点延迟），一次收口两处都对齐。
  // 节流：测速/心跳会连续触发多次，不必每次都重排这条 8px 的横条。
  scheduleProxyOverviewPaint();
  const stats = proxyStats(groups, dict, pIndex);
  const el = document.getElementById('page-proxies');
  const providerMap = providerData?.providers && typeof providerData.providers === 'object' ? providerData.providers : {};
  const subscriptions = Object.entries(providerMap).filter(([key, p]) =>
    String(p?.name || key) !== 'default' && (p?.vehicleType || '') !== 'Compatible').length;
  const subtitleText = proxySubtitleText(stats, subscriptions);
  if (el) {
    // 写进 dataset：切页时 showPage 就是按它刷副标题的，前后不会打架
    el.dataset.sub = subtitleText;
    const sub = document.getElementById('pageSubtitle');
    const title = document.getElementById('pageTitle');
    // 判断「顶栏现在显示的就是本页」而不是看页面自身的 hidden：页面预构建时还没
    // 揭开，但顶栏已经切成「代理」，这时写进去正是对的。
    if (sub && title && title.textContent === (el.dataset.title || '代理')) sub.textContent = subtitleText;
  }
  if (deadCountEl) {
    // 只有拿到运行时数据才谈得上「可用性」：配置预览里不显示数字
    deadCountEl.hidden = !(stats.live && stats.ready);
    const scoped = hiddenNodeCountStats(groups, dict, pIndex);
    deadCountEl.textContent = scoped ? String(scoped.dead) : '—';
    deadCountEl.dataset.group = scoped ? scoped.name : '';
    deadCountEl.dataset.scope = scoped ? scoped.scope : '';
    deadCountEl.title = !scoped ? '尚无运行时统计数据'
      : `所有组${proxyPrefs.hideDead ? '隐藏' : '不可用'} ${scoped.dead} 个节点（跨组/别名去重，含未测速）`;
  }
  setProxySummary(el, proxySummaryText(stats));
}

// 工具栏状态行的唯一写入口：三个功能按钮搬进顶栏后，工具栏只剩这一行文字，
// 没有提示内容时整条收起来，代理页不再顶着一条空白带。
function setProxySummary(el, text) {
  const root = el || (typeof document !== 'undefined' ? document.getElementById('page-proxies') : null);
  const summary = root && root.querySelector && root.querySelector('.proxy-summary');
  if (!summary) return;
  summary.textContent = text || '';
  const toolbar = summary.parentElement;
  // 兜底形态（顶栏容器缺失、按钮仍留在工具栏右侧）时整条不能收，按钮要一直可点
  if (toolbar && toolbar.classList.contains('proxy-toolbar')) {
    toolbar.hidden = !summary.textContent && !toolbar.querySelector('.proxy-toolbar-right');
  }
}

function renderProxyData(el) {
  if (!el) return;
  // Warm the address map as soon as proxy data is rendered, regardless of the
  // display toggle. This keeps disk reads off the user's first opt-in path.
  if (!providerServerLoaded && !providerServerLoadPromise) {
    void loadProviderServerAddresses().then(() => {
      if (el.isConnected && proxyPrefs.showNodeIP) refreshNodeServerAddressDisplay(el);
    }).catch(() => {});
  }
  // 重建前把浮层里的组卡放回旧列（随旧 body 一起销毁），避免浮层里留下弃件
  dismissProxyModalCards();
  syncAllLatencyButtons();
  const oldScroll = window.scrollY || 0;
  const groups = liveGroups(liveData);
  const dict = liveData && liveData.proxies && typeof liveData.proxies === 'object' ? liveData.proxies : {};
  const pIndex = providerIndexCache;
  // 渲染前先建好全局延迟表：后面每张卡片 O(1) 查表，不再各解析一次 history
  latencyTableFor(dict, pIndex);
  const allNodes = new Set(groups.flatMap(g => g.all));
  const live = !!(liveData && liveData.proxies);
  // 总开关关闭：运行缓存已作废，配置预览凑出来的组也不再显示——
  // 否则停核后整页仍是满满一组「点了也没用」的卡片，看起来像没停。
  const coreStopped = !!(state.status && !Number(state.status.running));
  if (coreStopped) groups.length = 0;
  const providerMap = providerData && providerData.providers && typeof providerData.providers === 'object' ? providerData.providers : {};
  if (proxyTabCountRefs) {
    proxyTabCountRefs.groupsCount.textContent = String(groups.length);
    proxyTabCountRefs.providersCount.textContent = String(Object.entries(providerMap).filter(([key, p]) => String(p?.name || key) !== 'default' && (p?.vehicleType || '') !== 'Compatible').length);
  }

  const oldBody = el.querySelector('.proxy-groups');
  if (oldBody) {
    oldBody.querySelectorAll('.proxy-node-grid').forEach(grid => { if (grid._cancelMount) grid._cancelMount(); });
    oldBody.remove();
  }
  if (marqueeObserver) marqueeObserver.disconnect();
  refreshProxyStats(groups, dict, pIndex);

  const body = h('div', { class: 'proxy-groups' });
  // 双排布局（zashboard「双列显示代理组」）：组卡/骨架卡按序左右两列交错排布，
  // 展开在卡片原位进行（见 groupCard / applyOpenGroups）。
  // 脚手架懒建——纯提示页（停核 / 读失败 / 暂无组）不需要两列空壳。
  let dualCols = null;
  let cardSeq = 0;
  const putCard = (c) => {
    if (proxyPrefs.twoColumn) {
      if (!dualCols) dualCols = appendDualScaffold(body);
      dualCols.children[cardSeq++ % 2].append(c);
    } else {
      body.append(c);
    }
  };
  if (proxyTabMode === 'providers') {
    body.classList.add('proxy-provider-cards');
    const entries = Object.entries(providerMap).filter(([key, provider]) => {
      const name = String(provider?.name || key);
      return name !== 'default' && (provider?.vehicleType || '') !== 'Compatible';
    });
    if (!entries.length) body.append(h('div', { class: 'empty', text: '暂无代理提供商。' }));
    entries.forEach(([key, provider]) => {
      try {
      const name = String(provider?.name || key);
      const proxies = Array.isArray(provider?.proxies) ? provider.proxies : (provider?.proxies && typeof provider.proxies === 'object' ? Object.values(provider.proxies) : []);
      const visibleProxies = proxies.filter(proxy => keepWhenHidingDead(
        String(proxy?.name || '未知节点'), nodeMeta(String(proxy?.name || '未知节点'), liveData?.proxies || {}, providerIndexCache)));
      const rawUpdated = provider?.updatedAt ? new Date(provider.updatedAt) : null;
      const age = rawUpdated && rawUpdated.getFullYear() > 2001 ? Math.max(0, Date.now() - rawUpdated.getTime()) : Infinity;
      const updated = age === Infinity ? '很久以前' : age < 60000 ? '刚刚' : age < 3600000 ? `${Math.floor(age / 60000)} 分钟前` : age < 86400000 ? `${Math.floor(age / 3600000)} 小时前` : `${Math.floor(age / 86400000)} 天前`;
      const info = provider?.subscriptionInfo || {};
      const used = Number(info.Download || 0) + Number(info.Upload || 0);
      const total = Number(info.Total || 0);
      const percent = total > 0 ? Math.min(100, used / total * 100) : 0;
      const usage = total || used || Number(info.Expire) ? h('div', { class: 'proxy-provider-usage' },
        h('div', { class: 'proxy-provider-usage-track' }, h('i', { style: `width:${percent.toFixed(1)}%` })),
        h('div', { class: 'proxy-provider-usage-labels' },
          h('span', { text: total ? `${formatProviderBytes(used)} / ${formatProviderBytes(total)} (${percent.toFixed(2)}%)` : formatProviderBytes(used) }),
          h('span', { text: Number(info.Expire) ? `到期时间：${new Date(Number(info.Expire) * 1000).toISOString().slice(0, 10)}` : '到期时间：不限时' }))) : null;
      const providerActions = h('div', { class: 'proxy-provider-actions' },
        h('button', { type: 'button', class: 'btn sm circle proxy-batch-btn proxy-provider-health', html: ALL_LATENCY_ICON, title: `测速 ${name}`, 'aria-label': `测速 ${name}` }),
        h('button', { type: 'button', class: 'btn sm circle proxy-batch-btn proxy-provider-refresh', html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9a7 7 0 0 1 11.7-2L20 12M4 12l2.7 5a7 7 0 0 0 11.7-2"/></svg>', title: `更新 ${name}`, 'aria-label': `更新 ${name}` }));
      const header = h('div', { class: 'proxy-provider-card-head' },
        h('div', { class: 'proxy-provider-card-main' },
          h('strong', { class: 'proxy-provider-title', text: name }),
          h('span', { class: 'proxy-provider-meta', text: `${provider?.vehicleType || provider?.type || '代理订阅'} · ${proxyPrefs.hideDead ? `${visibleProxies.length}/${proxies.length}` : proxies.length} 个节点` })),
        providerActions);
      const dots = h('div', { class: 'proxy-provider-preview proxy-provider-collapse-preview' }, ...visibleProxies.map(proxy => {
        const history = Array.isArray(proxy?.history) ? proxy.history : [];
        const delay = Number(history.length ? history[history.length - 1]?.delay : NaN);
        const nonNode = isBuiltinProxy(proxy?.name, proxy) && !isDirectProxy(proxy?.name, proxy);
        const status = nonNode || !Number.isFinite(delay) || delay < 0 ? 'is-unknown' : delay === 0 ? 'is-fail' : 'is-ok';
        return h('i', { class: `proxy-provider-dot ${status}`, 'data-proxy-health-node': String(proxy?.name || '') });
      }));
      const providerNodeGroup = { name: `provider:${name}`, now: '', live: true, all: [], cfgMap: cfgProxyMap() };
      const nodesBody = h('div', { class: 'proxy-provider-nodes proxy-provider-collapse-content' }, ...visibleProxies.map(proxy =>
        nodeCard(providerNodeGroup, String(proxy?.name || '未知节点'), proxy, liveData?.proxies || {}, providerIndexCache, true)));
      const initiallyOpen = visibleProxies.length > 0 && openProviderCards.has(name);
      if (visibleProxies.length) {
        nodesBody.hidden = !initiallyOpen;
        dots.hidden = initiallyOpen;
      }
      const collapseBody = visibleProxies.length
        ? h('div', { class: 'proxy-provider-collapse-body' + (initiallyOpen ? ' collapse-motion-open' : '') }, dots, nodesBody)
        : null;
      if (collapseBody) collapseBody._collapseOpen = initiallyOpen;
      if (!visibleProxies.length) openProviderCards.delete(name);
      const cardEl = h('article', { class: 'proxy-provider-card' + (initiallyOpen ? ' is-open' : '') }, header, ...(usage ? [usage] : []), h('span', { class: 'proxy-provider-updated', text: `更新于 ${updated}` }), ...(collapseBody ? [collapseBody] : [dots]));
      let toggleProvider = () => {};
      if (collapseBody) {
        toggleProvider = () => {
          const opening = !collapseBody._collapseOpen;
          if (opening) openProviderCards.add(name); else openProviderCards.delete(name);
          animateCollapseContentSwap(collapseBody, dots, nodesBody, opening);
          if (opening) nodesBody.querySelectorAll('.proxy-node').forEach(observeMarquee);
          cardEl.classList.toggle('is-open', opening);
        };
        bindCollapsibleCard(cardEl, header, collapseBody, null, toggleProvider, { clickAnywhere: true, ignoreSelector: '.proxy-provider-collapse-body' });
      }
      const refreshBtn = header.querySelector('.proxy-provider-refresh');
      refreshBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        refreshBtn.disabled = true; refreshBtn.classList.add('is-loading');
        try {
          await controller.request('PUT', '/providers/proxies/' + encodeURIComponent(name), undefined, { timeout: 75000 });
          invalidateProviderServerAddresses();
          await loadProviderServerAddresses(true);
          await refreshProxyDataSoft();
          uiToast(`已更新：${name}`);
        } catch (e) { uiToast(`更新失败：${name}（${e.message || e}）`); }
        finally { refreshBtn.disabled = false; refreshBtn.classList.remove('is-loading'); }
      });
      const healthBtn = header.querySelector('.proxy-provider-health');
      healthBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        setBatchButtonBusy(healthBtn, true);
        try {
          const query = `?url=${encodeURIComponent(TEST_URL)}&timeout=${BATCH_TIMEOUT}`;
          await controller.request('GET', `/providers/proxies/${encodeURIComponent(name)}/healthcheck${query}`, undefined, { timeout: 75000 });
          await refreshProxyDataSoft();
        } catch (e) { uiToast(`提供商测速失败：${name}（${e.message || e}）`); }
        finally { setBatchButtonBusy(healthBtn, false); }
      });
      body.append(cardEl);
      } catch (error) {
        // One malformed provider must not abort the whole page render after the
        // previous body has been removed (which otherwise presents as a blank tab).
        uiLog('warn', `代理提供商卡片渲染失败：${String(provider?.name || key)}`, String(error?.stack || error));
        body.append(note(`提供商「${String(provider?.name || key)}」卡片渲染失败，其余提供商仍可用。请查看工具日志。`, 'danger'));
      }
    });
    el.append(body);
    body.querySelectorAll('.proxy-provider-card.is-open .proxy-node').forEach(observeMarquee);
    syncHealthDots(el);
    return;
  }
  if (coreStopped) {
    // 总开关关闭后的即时态：不挂骨架、不报 API 错、不显示配置预览组，直接说明原因与去向。
    body.append(note('内核未运行，代理列表不可用。请到「主页」开启总开关。', 'warn'));
  } else if (liveError && !groups.length) {
    body.append(note('无法读取运行时代理列表：' + liveError + '。请确认内核已启动并配置 external-controller。', 'danger'));
  } else if (liveError && !live) {
    // 配置里能凑出组列表时页面看起来是正常的，不提示的话用户只会觉得
    // 「协议类型怎么全是未知」。这里把真实原因讲清楚。
    body.append(note('内核代理列表读取失败，当前是配置预览：协议类型、延迟、选中状态均不完整（' + liveError + '）。', 'danger'));
    // 常见根因逐条点破：这类设备上 wget 常常是缺 applet 的 toybox 软链接，
    // 光说「请确认内核已启动」会把人引到完全错误的方向。
    body.append(note(proxyFailureHint(liveError), 'danger'));
  } else if (!groups.length) {
    // 首次读取还没回来：先铺骨架，不留一整页空白（一次 CGI 往返
    // 常常要几百毫秒，空白会被看成「卡住 / 闪一下」）
    if (loadedOnce) body.append(h('div', { class: 'empty' }, '配置中暂无代理组。可在「配置 → 代理组」新建代理组。'));
    else for (let i = 0; i < 3; i++) putCard(skeletonGroup(i === 0 ? 6 : 4));
  } else {
    // 展开态由卡片自身的 openGroups/is-open 决定，原位展开，无需额外对齐
    groups.forEach(g => putCard(groupCard(g, dict, pIndex)));
  }
  el.append(body);
  syncHealthDots(el);
  // 双排布局：重建后仍处于展开态的组进浮层（数据刷新 / 刚勾上双排等场景），
  // 保证「紧凑两列 + 浮层展开」的形态不被重建打回原形。
  if (dualCols && openGroups.size) {
    // 双列模式沿用原来的单卡浮层：恢复唯一展开的代理组。
    const openName = [...openGroups][0];
    const opened = [...body.querySelectorAll('.proxy-group-card')]
      .find(cardEl => cardEl.dataset.proxyGroup === openName);
    if (opened) {
      if (opened._mountNodes) opened._mountNodes(false);
      moveCardToModal(opened, el);
    }
  }
  if (Math.abs((window.scrollY || 0) - oldScroll) > 2) window.scrollTo({ top: oldScroll });
}

// 读取失败时按错误特征给出可操作的指引，而不是一律「请确认内核已启动」。
function proxyFailureHint(err) {
  const e = String(err || '');
  if (/Unknown command|无可用的 HTTP 客户端|no HTTP client/i.test(e)) {
    return '原因：系统缺少可用的 HTTP 客户端（curl / wget 都跑不起来，常见于 wget 是指向 toybox 的软链接、而该 toybox 未编译 wget）。'
      + '处理：安装 Busybox 模块（KernelSU/Magisk 的 Busybox 均可）后重新打开本页；模块会自动改用 busybox wget。';
  }
  if (/Request Timeout|timed out|超时|Connection refused/i.test(e)) {
    return '原因：请求内核 API 超时或被拒绝。处理：确认内核已启动（主页总开关）；订阅节点多时可稍后重试。';
  }
  if (/401|Unauthorized|Forbidden/i.test(e)) {
    return '原因：external-controller 的 secret 不匹配。处理：在「配置 → 常规」核对密钥后重试。';
  }
  return '处理：确认内核已启动（主页总开关）；订阅节点多时稍后重试，或到「内核管理」查看日志。';
}

function isBuiltinProxy(name, meta) {
  const n = String(name || '').toUpperCase();
  const t = String(meta && meta.type || '').toUpperCase();
  const builtin = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE'];
  return builtin.includes(n) || builtin.includes(t) || n === 'DNS' || t === 'DNS';
}

// 与 zashboard 的 isLatencyTestable 保持一致：DIRECT 也是可测速的出站类型，
// 只有拒绝/阻断类策略不应发起延迟请求。
function isLatencyTestable(name, meta) {
  const n = String(name || '').trim().toUpperCase().replace(/_/g, '-');
  const t = String(meta && meta.type || '').trim().toUpperCase().replace(/_/g, '-');
  return !['REJECT', 'REJECT-DROP', 'BLOCK'].includes(n)
    && !['REJECT', 'REJECT-DROP', 'BLOCK'].includes(t);
}

// The only special exemption is exactly Zashboard's retained policy/group types.
// All ordinary nodes require their CURRENT latency > 0, regardless of `alive`.
function nodeIsDead(name, meta) {
  if (retainedByZashboard(meta)) return false;
  const hasResult = nodeLatencyResults.has(latencyIdentity(name, meta)) || latencySample(meta).exists;
  return hasResult && delayValue(name, meta) <= 0;
}
function nodeUnavailable(name, meta) {
  return !retainedByZashboard(meta) && delayValue(name, meta) <= 0;
}

// 「隐藏不可用节点」的保留规则：开关关着一律保留。
// 计数一定要用 nodeUnavailable，不能用这个 —— 开关关着时它对所有节点都返回 true。
function keepWhenHidingDead(name, meta) {
  if (!proxyPrefs.hideDead) return true;
  return !nodeUnavailable(name, meta);
}

function isDirectProxy(name, meta) {
  const n = String(name || '').trim().toUpperCase();
  const t = String(meta && meta.type || '').trim().toUpperCase();
  return n === 'DIRECT' || t === 'DIRECT';
}

// COMPATIBLE 是 mihomo 的兼容出站：策略组筛不出节点时出现，行为等效 DIRECT。
// 它走的是真实网络，所以和 DIRECT 一样可以测延迟（拒绝类策略才不能测）。
function isCompatibleProxy(name, meta) {
  const n = String(name || '').trim().toUpperCase().replace(/_/g, '-');
  const t = String(meta && meta.type || '').trim().toUpperCase().replace(/_/g, '-');
  return n === 'COMPATIBLE' || t === 'COMPATIBLE';
}

// 普通节点和 DIRECT 可测速；其它内置策略不显示测速按钮，也不参与测速。
function isProxySpeedTestable(name, meta) {
  // DIRECT 与 COMPATIBLE 都是真实出站，可以测速
  if (isDirectProxy(name, meta) || isCompatibleProxy(name, meta)) return true;
  return !isBuiltinProxy(name, meta) && isLatencyTestable(name, meta);
}

// Config is authoritative for group icons, including when API groups lack icon.
function groupIconSource(group) {
  if (!proxyPrefs.showIcons) return '';
  const configs = Array.isArray(state.cfg?.['proxy-groups']) ? state.cfg['proxy-groups'] : [];
  const config = configs.find(g => g && String(g.name) === group.name) || group.cfg;
  const src = typeof config?.icon === 'string' ? config.icon.trim() : '';
  if (/^https?:\/\//i.test(src)) return src;
  if (/^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/i.test(src)) return src;
  return '';
}
function groupIcon(group) {
  const src = groupIconSource(group);
  if (!src) return null;
  const img = h('img', {class: 'proxy-group-icon', src, alt: '', width: 44, height: 44,
    loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer'});
  img.onerror = () => img.remove();
  return img;
}

export async function renderConnectionProxyGroupCards(chainNames) {
  const snapshot = await fetchProxySnapshot();
  if (!adoptProxyData(snapshot.proxies)) throw new Error('当前代理列表不完整');
  if (snapshot.providers?.providers) {
    providerData = snapshot.providers;
    providerIndexCache = providerProxyMap(providerData);
  }
  const dict = liveData?.proxies || {};
  const pIndex = providerIndexCache;
  const names = new Set((Array.isArray(chainNames) ? chainNames : []).map(String));
  return liveGroups(liveData).filter(group => names.has(group.name)).map(group => {
    const icon = groupIcon(group);
    const visibleNames = group.all.filter(name => keepWhenHidingDead(name, nodeMeta(name, dict, pIndex)));
    const countText = `${proxyPrefs.hideDead ? `${visibleNames.length}/` : ''}${group.all.length} 个节点`;
    const count = h('span', { class: 'proxy-group-node-count proxy-group-count-clip' },
      h('span', { class: 'proxy-group-count-text', text: countText }));
    const title = h('div', { class: 'proxy-group-title' },
      h('span', { class: 'proxy-group-name' }, h('span', { class: 'proxy-group-name-text', text: group.name })),
      badge(group.type || '代理组', 'b'), count);
    const now = h('div', { class: 'proxy-group-now' },
      h('span', { class: 'proxy-group-now-label', text: '当前：' }),
      h('span', { class: 'proxy-group-now-clip' }, h('span', { class: 'proxy-group-now-text', text: group.now || '未选择' })));
    let result = null;
    const batch = h('button', { type: 'button', class: 'btn sm circle proxy-batch-btn', html: ALL_LATENCY_ICON,
      title: '测速此代理组的全部节点', 'aria-label': '测速此代理组的全部节点', disabled: !group.live,
      onclick: event => { event.stopPropagation(); testGroupAll(group, dict, pIndex, batch, { card: result }); } });
    const head = h('div', { class: 'proxy-group-head' + (icon ? '' : ' no-icon') }, title, now,
      h('div', { class: 'proxy-group-head-actions' }, batch));
    if (icon) head.prepend(icon);
    const grid = h('div', { class: 'proxy-node-grid' }, ...(visibleNames.length ? visibleNames.map(name =>
      nodeCard(group, name, nodeMeta(name, dict, pIndex) || dict[name] || {}, dict, pIndex))
      : [emptyHintEl()]));
    result = card();
    // 与代理页组卡片一样用 .card（底色 --card，随卡片透明度）
    result.classList.add('card', 'proxy-group-card', 'single-column', 'connection-proxy-group', 'is-open');
    result.dataset.proxyGroup = group.name;
    result.append(head, h('div', { class: 'proxy-node-body proxy-group-collapse-body' }, grid));
    observeGroupMarquee(result.querySelector('.proxy-group-name'));
    observeMarqueeClip(count);
    observeNowMarquee(now.querySelector('.proxy-group-now-clip'));
    return result;
  });
}

function groupCard(group, dict, pIndex) {
  const isOpen = openGroups.has(group.name);
  const current = group.now || '';
  // 展开/收起的唯一实现：右上角按钮与「点组头/卡片」共用，组卡独立保留展开态。
  const applyOpenGroups = () => {
    const page = document.getElementById('page-proxies');
    if (!page) return;
    const groupsBody = page.querySelector('.proxy-groups');
    const dualMode = !!(groupsBody && groupsBody.classList.contains('dual'));
    const modal = dualMode ? page.querySelector(':scope > .proxy-modal') : null;
    const modalCardWillReturn = !!(modal && !modal.hidden
      && [...modal.querySelectorAll('.proxy-modal-body .proxy-group-card')]
        .some(cardEl => !openGroups.has(cardEl.dataset.proxyGroup)));
    page.querySelectorAll('.proxy-group-card').forEach(groupCardEl => {
      const isThis = openGroups.has(groupCardEl.dataset.proxyGroup);
      const body = groupCardEl.querySelector('.proxy-node-body');
      if (body) {
        if (dualMode && !isThis && groupCardEl.closest('.proxy-modal-body')) {
          // 收起中的浮层卡保留展开内容参与整卡 FLIP 回位，完成后立即重置折叠态。
        } else if (dualMode && !isThis) {
          forceHideProxyNodeBody(body);
        } else {
          if (dualMode && isThis && modalCardWillReturn) {
            // Nested long-press replaces the modal card. Keep the incoming group
            // collapsed until the previous modal card has finished its return FLIP;
            // the expansion animation is started from that return's finish callback.
            resetCollapseBody(body, false);
            groupCardEl._pendingModalExpand = true;
          } else if (dualMode) {
            animateDynamicCollapseBody(body, isThis, () => {
              if (isThis && groupCardEl._mountNodes) groupCardEl._mountNodes(false);
            });
          } else {
            const preview = body.querySelector('.proxy-group-collapse-preview');
            const content = body.querySelector('.proxy-group-collapse-content');
            if (!preview || !content) return;
            if (!isThis) {
              if (body._collapseOpen) animateCollapseContentSwap(body, preview, content, false);
            } else {
              const grid = body.querySelector('.proxy-node-grid');
              const preparing = groupCardEl.querySelector('.proxy-group-preparing');
              if (grid?._nodesBuilt) {
                if (preparing) preparing.hidden = true;
                animateCollapseContentSwap(body, preview, content, true);
              } else if (groupCardEl._prepareNodes) {
                if (preparing) preparing.hidden = false;
                const ready = groupCardEl._prepareNodes();
                if (body._pendingNodePrepare !== ready) {
                  body._pendingNodePrepare = ready;
                  ready.then(() => {
                    if (body._pendingNodePrepare === ready) body._pendingNodePrepare = null;
                    if (preparing) preparing.hidden = true;
                    if (groupCardEl.isConnected && openGroups.has(groupCardEl.dataset.proxyGroup)) {
                      animateCollapseContentSwap(body, preview, content, true);
                    }
                  });
                }
              }
            }
          }
        }
      }
      groupCardEl.classList.toggle('is-open', isThis);
    });
    if (dualMode) {
      const modal = page.querySelector(':scope > .proxy-modal');
      const host = modal && modal.querySelector('.proxy-modal-body');
      let returning = false;
      const cards = [...page.querySelectorAll('.proxy-group-card')];
      const incomingCard = modalCardWillReturn
        ? cards.find(cardEl => openGroups.has(cardEl.dataset.proxyGroup)) : null;
      const expandIncomingCard = () => {
        if (!incomingCard?._pendingModalExpand) return;
        // Let the old card's final styles and the new card's collapsed state paint
        // for one frame before starting the height/grid transition. Starting both
        // mutations in the FLIP finish task can be coalesced into one style update,
        // which makes the incoming expansion appear instant instead of animated.
        requestAnimationFrame(() => {
          incomingCard._pendingModalExpand = false;
          if (!incomingCard.isConnected || !openGroups.has(incomingCard.dataset.proxyGroup)) return;
          animateDynamicCollapseBody(incomingCard.querySelector('.proxy-node-body'), true, () => {
            if (incomingCard._mountNodes) incomingCard._mountNodes(false);
          });
        });
      };
      // In a nested long-press, the next group lives inside the currently modalized
      // card. Detach/promote it before FLIPing its ancestor back to the grid; otherwise
      // both animations transform the same large node subtree during the same frames.
      cards.forEach(groupCardEl => {
        if (openGroups.has(groupCardEl.dataset.proxyGroup)) moveCardToModal(groupCardEl, page);
      });
      cards.forEach(groupCardEl => {
        if (openGroups.has(groupCardEl.dataset.proxyGroup)) return;
        if (groupCardEl._dualMarker && groupCardEl._dualMarker.isConnected) {
          if (host && groupCardEl.parentElement === host && animateDualCardReturn(groupCardEl, modal, expandIncomingCard)) returning = true;
          else {
            groupCardEl._dualMarker.replaceWith(groupCardEl);
            groupCardEl._dualMarker = null;
            refreshCardNowMarquee(groupCardEl);
          }
        }
      });
      if (!returning) {
        expandIncomingCard();
        if (modal && host && !host.querySelector('.proxy-group-card')) modal.hidden = true;
        syncProxyModalLock(modal);
      }
    } else {
      dismissProxyModalCards();
    }
  };
  const toggleGroupOpen = () => {
    const page = document.getElementById('page-proxies');
    const dualMode = !!page?.querySelector('.proxy-groups')?.classList.contains('dual');
    if (dualMode) {
      // 双列模式维持原来的单卡浮层交互；单列模式允许多个组同时展开。
      setOpenGroups(openGroups.has(group.name) ? [] : [group.name]);
    } else {
      const next = new Set(openGroups);
      if (next.has(group.name)) next.delete(group.name);
      else next.add(group.name);
      setOpenGroups([...next]);
    }
    applyOpenGroups();
  };
  // 延迟胶囊本身就是测速入口（zashboard 同款）：展开、收起都能点，测的是
  // 该组当前选中链条末端的叶子节点；点它不该顺带展开/收起组头。
  const onDelayChipClick = (ev) => {
    ev.stopPropagation();
    const cardEl = ev.currentTarget.closest('.proxy-group-card');
    const g = (cardEl && cardEl._proxyGroup) || group;
    testGroupHeadDelay(g, dict, pIndex, cardEl);
  };
  const makeDelayChip = () => h('button', {
    type: 'button', class: 'proxy-latency-tag proxy-group-delaytag', hidden: true,
    'aria-label': '测速当前选中节点',
    onpointerdown: (ev) => ev.stopPropagation(),
    onclick: onDelayChipClick,
  }, h('span', { class: 'proxy-node-delay' }));
  const visibleCount = group.all.filter(name => keepWhenHidingDead(name, nodeMeta(name, dict, pIndex))).length;
  const nodeCountText = `${proxyPrefs.hideDead ? `${visibleCount}/` : ''}${group.all.length} 个节点`;
  const makeNodeCount = () => {
    const count = h('span', { class: 'proxy-group-node-count' }, h('span', { class: 'proxy-group-count-text', text: nodeCountText }));
    count.classList.add('proxy-group-count-clip');
    return count;
  };
  const title = h('div', { class: 'proxy-group-title' },
    h('span', { class: 'proxy-group-name' }, h('span', { class: 'proxy-group-name-text', text: group.name })),
    badge(group.type || '代理组', 'b'),
    makeNodeCount(),
    // 类型徽章后的延迟胶囊：与单节点卡片里的胶囊同款样式
    // （.proxy-latency-tag 外壳 + .proxy-node-delay 内容：数字/闪电/红叹号）
    makeDelayChip());
  // 双排紧凑卡的「类型」副本容器：单列模式隐藏（徽章跟在组名后），
  // 双排模式落到组名下面一行；延迟胶囊改放第三行（见 rowDelay，与「当前」同行对齐）。
  const meta = h('div', { class: 'proxy-group-meta' },
    badge(group.type || '代理组', 'b'),
    makeNodeCount());
  observeMarqueeClip(title.querySelector('.proxy-group-count-clip'));
  observeMarqueeClip(meta.querySelector('.proxy-group-count-clip'));
  // 双排紧凑卡第三行右侧的延迟胶囊：与「当前选择」同一行，贴在展开按钮正下方
  // （zashboard 同款：当前节点靠左，延迟数字靠右）；单列/浮层整宽卡隐藏，
  // 延迟仍跟在标题徽章后面显示。
  const rowDelay = h('div', { class: 'proxy-group-row-delay' }, makeDelayChip());
  const icon = groupIcon(group);

  // 「当前节点」独立成行（网格第二行）：单列模式下与组名同宽，双排模式下横贯
  // 整张卡片（延伸到展开按钮下方）；文字超宽时走跑马灯滚动（observeNowMarquee）。
  // 结构固定为「当前： | [A → B]」——前缀定宽不滚，后面整段（当前节点 + 最终
  // 出站）放在同一个 clip 里：
  //   * 永远单行（不折行，折行会让双排窄卡忽高忽低）；
  //   * 放不下时整段一起跑马灯，「当前」和「最终出站」都不会缺字；
  //   * 只有「当前」时退化成原来那套单名滚动，行为不变。
  const nowCurText = h('span', { class: 'proxy-group-now-cur', text: current || (group.live ? '未选择' : '点击刷新读取当前节点') });
  // 「最终出站」（zashboard「显示最终出站」同款）：now 本身还是代理组时，
  // 紧跟一段「→ 叶子节点」，显示这条选择链末端真正出网的节点。
  const nowLeaf = h('span', { class: 'proxy-group-now-leaf', hidden: true },
    h('span', { class: 'proxy-group-now-arrow', html: NOW_LEAF_ARROW_SVG }),
    h('span', { class: 'proxy-group-now-leaf-text' }));
  const nowClipBox = h('span', { class: 'proxy-group-now-clip' },
    h('span', { class: 'proxy-group-now-text' }, nowCurText, nowLeaf));
  const now = h('div', { class: 'proxy-group-now' },
    h('span', { class: 'proxy-group-now-label', text: current || group.live ? '当前：' : '' }),
    nowClipBox);
  const batchBtn = h('button', {
    type: 'button', class: 'btn sm circle proxy-batch-btn', html: ALL_LATENCY_ICON,
    title: group.live ? '测速此代理组的全部节点' : '启动内核后才能测速',
    'aria-label': '测速此代理组的全部节点', disabled: !group.live,
    onclick: (ev) => {
      ev.stopPropagation();
      testGroupAll(group, dict, pIndex, batchBtn);
    },
  });
  if (batchTestingGroups.has(group.name)) setBatchButtonBusy(batchBtn, true);
  const headActions = h('div', { class: 'proxy-group-head-actions' }, batchBtn);
  // 组头是 CSS 网格：第一行「图标 | 组名 | 按钮」（展开按钮与组名对齐），
  // 第二行「当前节点」——单列模式与组名同宽，双排模式横贯整卡（含按钮下方）。
  // 无图标时切 no-icon 模板，避免留下空的图标列把组名右推。
  const head = h('div', { class: 'proxy-group-head' + (icon ? '' : ' no-icon') }, title, now, headActions, meta, rowDelay);
  if (icon) head.prepend(icon);
  observeNowMarquee(nowClipBox);
  const getVisibleNames = () => group.all.filter(name => {
    const meta = nodeMeta(name, dict, pIndex);
    if (!keepWhenHidingDead(name, meta)) return false;
    return true;
  });
  const grid = h('div', { class: 'proxy-node-grid' });
  const singleColumn = !proxyPrefs.twoColumn;
  let preview = null, content = null, nodeBody;
  if (singleColumn) {
    // The collapsed preview must respect the same hide-dead filter as expanded nodes.
    const previewNames = getVisibleNames();
    const dots = previewNames.slice(0, 32).map(name => {
      const meta = nodeMeta(name, dict, pIndex);
      const delay = delayValue(name, meta);
      const hasResult = hasLatencyResult(name, meta, dict);
      const status = (isBuiltinProxy(name, meta) && !isDirectProxy(name, meta)) || !hasResult || !Number.isFinite(delay) || delay < 0
        ? 'is-unknown' : delay === 0 ? 'is-fail' : 'is-ok';
      return h('i', { class: `proxy-provider-dot ${status}`, 'data-proxy-health-node': String(name) });
    });
    preview = h('div', { class: 'proxy-provider-preview proxy-group-collapse-preview' },
      ...dots);
    content = h('div', { class: 'proxy-group-collapse-content' }, grid);
    nodeBody = h('div', { class: 'proxy-node-body proxy-group-collapse-body' + (isOpen ? ' collapse-motion-open' : '') }, preview, content);
    preview.hidden = isOpen;
    content.hidden = !isOpen;
    nodeBody._collapseOpen = isOpen;
  } else {
    nodeBody = h('div', { class: 'proxy-node-body' }, grid);
    nodeBody.hidden = !isOpen;
  }
  const c = card();
  c.classList.add('proxy-group-card');
  if (singleColumn) c.classList.add('single-column');
  // 双排布局靠它控制组测速按钮显隐（仅展开的组显示）；单列模式无副作用
  if (isOpen) c.classList.add('is-open');
  c.dataset.proxyGroup = group.name;
  c.addEventListener('contextmenu', ev => {
    // 手机上长按会触发 contextmenu。双列布局与点卡片完全一致：把当前组卡片弹入浮层；
    // 单列布局则跳到本组当前选中的子策略组（如果选中项是普通节点则不做跳转）。
    ev.preventDefault();
    ev.stopPropagation();
    const page = document.getElementById('page-proxies');
    const currentDict = liveData?.proxies || dict;
    // PASS / REJECT / DIRECT 等内置出站策略不提供长按快捷操作。
    if (isBuiltinProxy(group.name, nodeMeta(group.name, currentDict, providerIndexCache) || group)) return;
    const dualMode = !!page?.querySelector('.proxy-groups')?.classList.contains('dual');
    const selectedName = String(currentDict?.[group.name]?.now || '');
    const selectedMeta = nodeMeta(selectedName, currentDict, providerIndexCache);
    if (!selectedName || !Array.isArray(selectedMeta?.all)) return;
    const target = [...(page?.querySelectorAll('.proxy-group-card') || [])]
      .find(cardEl => cardEl.dataset.proxyGroup === selectedName);
    if (!target) return;
    // 双列直接把当前选中的子策略组卡片放进浮层；单列则展开并滚动到该组原位。
    if (dualMode) setOpenGroups([selectedName]);
    else {
      const nextOpenGroups = new Set(openGroups);
      nextOpenGroups.add(selectedName);
      setOpenGroups([...nextOpenGroups]);
    }
    applyOpenGroups();
    if (!dualMode) {
      // 先前展开组的收起动画会改变目标卡片的文档位置；等 260ms 高度动画结束后再测量，
      // 否则按旧位置滚动，前一张卡片收起后目标就会被推到导航栏上方甚至视口外。
      setTimeout(() => requestAnimationFrame(() => {
        if (!target.isConnected || !openGroups.has(selectedName)) return;
        // 单列跳转后把目标组放到顶部标题栏下方，而不是视口正中。
        const topNav = document.getElementById('appbar');
        const desiredTop = (topNav?.getBoundingClientRect().bottom || 0) + 12;
        const delta = target.getBoundingClientRect().top - desiredTop;
        if (Math.abs(delta) > 2) window.scrollBy({ top: delta, behavior: 'smooth' });
      }), 300);
    }
  });
  c._proxyGroup = group;
  c._toggleOpen = toggleGroupOpen;   // 浮层暗底点击复用同一条展开/收起路径
  c.append(head, nodeBody);
  observeGroupMarquee(c.querySelector('.proxy-group-name'));
  syncGroupDelayChip(c);             // 建卡即按当前数据填延迟 chip
  paintFinalOutbound(c, dict);       // 同理：建卡即按当前数据填「→ 最终出站」
  // 点组头（图标/组名/当前节点/空白处）或卡片边距也能展开/收起，不必瞄准
  // 右上角的小按钮。排除两类点击：节点区里是选节点/测速，按钮（展开钮、
  // 组测速）各有自己的处理 —— 它们还会 stopPropagation，这里再兜一层。
  bindCollapsibleCard(c, head, nodeBody, null, toggleGroupOpen);

  // 懒挂载：以前不管收起展开，每个组的全部节点卡片都在渲染时建好，
  // 大订阅一次就是上千张卡 —— 切页重建和点击展开都会被这一下卡住。
  // 现在收起的组只留组头，展开时才建；并且分批插入，首屏先出来。
  let mounted = false;
  c._mountNodes = (full, stageUntilReady = false) => {
    if (mounted) return c._mountPromise || Promise.resolve();
    mounted = true;
    const visibleNames = getVisibleNames();
    if (!visibleNames.length) {
      grid.append(emptyHintEl());
      grid._nodesBuilt = true;
      flushPendingNodesSync(grid);
      c._mountPromise = Promise.resolve();
      return c._mountPromise;
    }
    c._mountPromise = mountNodeCards(grid, visibleNames, group, dict, pIndex, full, stageUntilReady);
    return c._mountPromise;
  };
  c._prepareNodes = () => c._mountNodes(false, true);
  if (isOpen) c._mountNodes(false, singleColumn);
  else if (singleColumn) queueProxyNodePrebuild(c);
  return c;
}

// 一帧塞几百张卡片必然掉帧：先出前 N 张，剩下的交给后续帧。
// full=true 用于批量测速——结果要写回卡片，必须一次建完。
// 每帧插入的卡片数由执行层按渲染能力给出：管理器 WebView 更小批，避免长任务卡交互
const CARD_CHUNK = POLICY.cardChunk;
function emptyHintEl() {
  return h('div', { class: 'empty' }, proxyPrefs.hideDead ? '没有符合当前筛选的节点' : '此代理组暂无节点');
}

// ---------- 按提供商分组（与 zashboard 一致的组内小节） ----------
// 「是不是代理合集节点」以配置为准，不能只拿名字去 provider 索引里撞：
// 索引按裸名建键，本地手写节点与合集节点同名时就会误判（实测截图里本地
// 的 PASS、直连出口、嵌套组「国内节点」全被挂上了合集小节头）。判定链：
//   1) 名字（或其裸名）在配置 proxies 里手写过、或是任一代理组名 → 本地；
//   2) 「合集/节点」前缀写法：前缀必须是 proxy-providers 里真实声明的合集，
//      且本组的 use 包含它（查不到组配置时只认声明这一层）；
//   3) 裸名：provider 索引命中，且提供商同样落在声明 + use 范围内。
// 三条都不满足才是本地节点，不设小节。
function providerAttributionCtx(group, pIndex) {
  const cfg = state.cfg || {};
  const declared = new Set(Object.keys(cfg['proxy-providers'] || {}));
  const local = new Set(cfgProxyMap().keys());
  const cfgGroups = Array.isArray(cfg['proxy-groups']) ? cfg['proxy-groups'] : [];
  cfgGroups.forEach(g => { if (g && g.name != null) local.add(String(g.name)); });
  const gcfg = (group && group.cfg) || cfgGroups.find(g => g && group && String(g.name) === String(group.name)) || null;
  const use = gcfg && Array.isArray(gcfg.use) ? gcfg.use.map(String) : null;
  return { declared, local, use, pIndex };
}

function nodeProviderName(name, ctx) {
  if (!ctx) return '';
  const s = String(name);
  const bare = bareNodeName(s);
  const leaf = bare || s;
  // 1) 本地定义优先：手写节点与代理组名一律不算合集节点
  if (ctx.local.has(s) || ctx.local.has(leaf)) return '';
  // 2) 「合集/节点名」前缀写法
  if (bare) {
    const prefix = s.slice(0, s.length - bare.length - 1);
    if (ctx.declared.has(prefix) && (!ctx.use || ctx.use.includes(prefix))) return prefix;
    return '';
  }
  // 3) 裸名查 provider 索引
  const p = ctx.pIndex && ctx.pIndex.get(s);
  if (p && p._providerName) {
    const prov = String(p._providerName);
    if (ctx.declared.has(prov) && (!ctx.use || ctx.use.includes(prov))) return prov;
  }
  return '';
}

// 把一串节点名按提供商切成有序小节（保持组内原有顺序、按首次出现排列）。
// provider 为 '' 的是本地手写节点：只占位不设小节头（分组只需管代理合集
// 来源的节点，本地节点平铺在原位置即可）。
function providerSections(names, group, pIndex) {
  const ctx = providerAttributionCtx(group, pIndex);
  const out = [];
  const byKey = new Map();
  names.forEach(name => {
    const prov = nodeProviderName(name, ctx);
    let sec = byKey.get(prov);
    if (!sec) { sec = { provider: prov, names: [] }; byKey.set(prov, sec); out.push(sec); }
    sec.names.push(name);
  });
  return out;
}

// 小节标题行：提供商名 + 节点数，横贯网格整行。
function providerHeadEl(sec) {
  return h('div', { class: 'proxy-provider-head', dataset: { provider: sec.provider || '' } },
    h('span', { class: 'proxy-provider-name', text: sec.provider || '本地配置' }),
    h('span', { class: 'proxy-provider-count', text: sec.names.length + ' 个节点' }),
    h('span', { class: 'proxy-provider-line' }));
}

// 增量同步（syncGroupCardNodes）后的分组头对齐：节点卡顺序仍由 group.all
// 决定，头是可移动的 —— 按当前可见名单重算小节，该建的建、该删的删、
// 该挪到小节首卡之前的挪。不重建节点卡，不丢滚动与测速状态。
function syncProviderHeaders(grid, group, dict, pIndex, cardByName) {
  const heads = new Map();
  grid.querySelectorAll('.proxy-provider-head').forEach(el => heads.set(el.dataset.provider || '', el));
  const dropAll = () => heads.forEach(el => el.remove());
  if (!proxyPrefs.groupByProvider) { dropAll(); return; }
  const visibleNames = group.all.filter(n => keepWhenHidingDead(n, nodeMeta(n, dict, pIndex)));
  const sections = providerSections(visibleNames, group, pIndex);
  // 一个合集节点都没有（纯本地组、或订阅数据还没拉到）：不加任何头，
  // 与未分组时一模一样；provider 数据到达后页面会重渲染，届时自然出现。
  if (!sections.some(s => s.provider)) { dropAll(); return; }
  // 本地节点（provider 为空）不设小节：只对合集小节建/挪小节头
  const wanted = new Map(sections.filter(s => s.provider).map(s => [s.provider, s]));
  heads.forEach((el, key) => { if (!wanted.has(key)) el.remove(); });
  wanted.forEach((sec, key) => {
    const firstCard = cardByName && cardByName.get(sec.names[0]);
    if (!firstCard) return;   // 该小节当前没有已挂载的卡（理论上不会发生）
    let el = heads.get(key);
    if (!el) el = providerHeadEl(sec);
    const cnt = el.querySelector('.proxy-provider-count');
    if (cnt) cnt.textContent = sec.names.length + ' 个节点';
    const nm = el.querySelector('.proxy-provider-name');
    if (nm) nm.textContent = sec.provider || '本地配置';
    if (el.nextElementSibling !== firstCard) firstCard.before(el);
  });
}
function mountNodeCards(grid, names, group, dict, pIndex, full, stageUntilReady = false) {
  let resolveMount;
  const mountedPromise = new Promise(resolve => { resolveMount = resolve; });
  const finish = (commit = true, staged = null, stagedCards = []) => {
    if (commit && staged) {
      grid.append(staged);
      stagedCards.forEach(observeMarquee);
    }
    if (commit) {
      grid._nodesBuilt = true;
      flushPendingNodesSync(grid);
    }
    resolveMount();
  };
  const items = [];
  if (proxyPrefs.groupByProvider) {
    const sections = providerSections(names, group, pIndex);
    if (sections.some(s => s.provider)) {
      sections.forEach(sec => {
        if (sec.provider) items.push({ head: sec });
        sec.names.forEach(name => items.push({ name }));
      });
    }
  }
  if (!items.length) names.forEach(name => items.push({ name }));
  if (typeof DocumentFragment === 'undefined') {
    items.forEach(it => {
      if (it.head) { grid.append(providerHeadEl(it.head)); return; }
      if (!keepWhenHidingDead(it.name, nodeMeta(it.name, dict, pIndex))) return;
      const el = nodeCard(group, it.name, nodeMeta(it.name, dict, pIndex), dict, pIndex);
      grid.append(el);
      observeMarquee(el);
    });
    finish();
    return mountedPromise;
  }
  let i = 0, raf = 0, cancelled = false;
  const staging = stageUntilReady ? document.createDocumentFragment() : null;
  const stagedCards = [];
  grid._cancelMount = () => {
    cancelled = true;
    cancelAnimationFrame(raf);
    resolveMount();
  };
  const step = () => {
    if (cancelled || !grid.isConnected) { resolveMount(); return; }
    const started = performance.now();
    const end = Math.min(items.length, i + CARD_CHUNK);
    const frag = document.createDocumentFragment();
    const made = [];
    for (; i < end; i++) {
      if (!full && made.length && performance.now() - started >= 5) break;
      const it = items[i];
      if (it.head) { frag.append(providerHeadEl(it.head)); continue; }
      const name = it.name;
      if (!keepWhenHidingDead(name, nodeMeta(name, dict, pIndex))) continue;
      try {
        const el = nodeCard(group, name, nodeMeta(name, dict, pIndex), dict, pIndex);
        made.push(el);
        frag.append(el);
      } catch (e) {
        console.warn('节点卡构建失败', name, e);
      }
    }
    if (staging) {
      staging.append(frag);
      stagedCards.push(...made);
    } else {
      grid.append(frag);
      made.forEach(observeMarquee);
    }
    if (i < items.length) {
      if (full) step();
      else raf = requestAnimationFrame(step);
    } else {
      finish(true, staging, stagedCards);
    }
  };
  if (full) step();
  else raf = requestAnimationFrame(step);
  return mountedPromise;
}

function flushPendingNodesSync(grid) {
  const groupName = grid && grid._syncPending;
  if (!groupName) return;
  grid._syncPending = '';
  syncGroupCardNodes(groupName);
}

// 按当前筛选就地增删一个代理组里的节点卡。
//
// 为什么需要：可用性会变（一次组测速可能让一批节点从不通过变可用，也可能反过来），
// 而卡片是渲染时按当时的可用性建好的。不重新对齐的话，被「隐藏不可用节点」筛掉的节点
// 即使已经恢复也不会出现 —— 用户看到的就是「测速当前代理组后可用节点没显示出来」。
// 只动这一个组里变化的那几张卡：整页重绘会丢掉懒挂载进度、展开状态和滚动位置。
function syncGroupCardNodes(groupName) {
  if (typeof document === 'undefined') return;
  const page = document.getElementById('page-proxies');
  const cardEl = page && [...page.querySelectorAll('.proxy-group-card')]
    .find(el => el.dataset.proxyGroup === groupName);
  const group = cardEl && cardEl._proxyGroup;
  const grid = cardEl && cardEl.querySelector('.proxy-node-grid');
  if (!group || !grid) return;
  const dict = (liveData && liveData.proxies) || {};
  const meta = n => nodeMeta(n, dict, providerIndexCache);
  const visibleNames = group.all.filter(n => keepWhenHidingDead(n, meta(n)));
  const existing = new Map();
  grid.querySelectorAll('.proxy-node').forEach(el => existing.set(el.dataset.proxyNode, el));
  // 上一轮挂载途中摘过卡片（统计行还没刷）时，这一次要连统计一起补齐
  let changed = !!grid._syncChanged;
  grid._syncChanged = false;
  // 1) 已经不符合筛选的卡片摘掉
  existing.forEach((el, name) => {
    if (visibleNames.includes(name)) return;
    el.remove();
    existing.delete(name);
    changed = true;
  });
  if (!grid._nodesBuilt) {
    // 卡片还在分批挂载：等它收尾再补，避免和挂载流程重复插同一张卡。
    grid._syncPending = groupName;
    if (changed) grid._syncChanged = true;
    return;
  }
  // 2) 缺卡的补回来，并保持 group.all 的顺序（插在上一个可见节点之后）
  let prev = null;
  visibleNames.forEach(name => {
    let el = existing.get(name);
    if (!el) {
      try {
        el = nodeCard(group, name, meta(name), dict, providerIndexCache);
      } catch (e) {
        console.warn('节点卡构建失败', name, e);
        return;
      }
      if (prev) prev.after(el); else grid.prepend(el);
      observeMarquee(el);
      existing.set(name, el);
      changed = true;
    }
    prev = el;
  });
  // 空态提示跟着走：有卡就别留着「没有符合当前筛选的节点」，没卡就要显示它
  const hint = grid.querySelector('.empty');
  if (existing.size) {
    if (hint) { hint.remove(); changed = true; }
  } else if (!hint) {
    grid.append(emptyHintEl());
    changed = true;
  }
  // 按提供商分组的小节头跟着卡片增删对齐（建/删/挪/改计数，不动节点卡本身）
  syncProviderHeaders(grid, group, dict, providerIndexCache, existing);
  // 卡片增删会改变「已隐藏 N 个」这类统计，顺手把统计行对齐
  if (changed) refreshProxyStats();
}

// ---------- 文字过长时滚动（节点名 / 组头「当前节点」共用） ----------
// 卡片宽度有限，长文本只显示一截；超宽的才挂上滚动。
// 注意卡片带 content-visibility: auto——屏幕外的卡片不参与布局，此时量到的
// 宽度是 0，所以测量必须等卡片真正进入视口再做（IntersectionObserver）。
let marqueeObserver = null;
function observeMarqueeClip(clip) {
  if (!clip) return;
  if (typeof IntersectionObserver === 'undefined') { measureMarquee(clip); return; }
  if (!marqueeObserver) {
    marqueeObserver = new IntersectionObserver(entries => {
      entries.forEach(e => {
        if (!e.isIntersecting) return;
        marqueeObserver.unobserve(e.target);   // 量过一次就不再关注
        measureMarquee(e.target);
      });
    }, { rootMargin: '160px 0px' });
  }
  marqueeObserver.observe(clip);
}
function observeMarquee(nodeEl) {
  if (!nodeEl?.querySelector) return;
  observeMarqueeClip(nodeEl.querySelector('.proxy-node-name'));
  observeMarqueeClip(nodeEl.querySelector('.proxy-node-server-address'));
}
// 组头「当前节点」行：创建时登记；选中节点变化后由 refreshNowMarquee 重测
function observeNowMarquee(nowEl) { observeMarqueeClip(nowEl); }
function observeGroupMarquee(nameEl) { observeMarqueeClip(nameEl); }
function refreshNowMarquee(clip) {
  if (!clip) return;
  clip.classList.remove('is-overflow');
  clip.style.removeProperty('--node-shift');
  // 已布局（在视口内）立即重量；还没布局的重新登记，等进视口再量
  if (clip.clientWidth) measureMarquee(clip);
  else observeMarqueeClip(clip);
}
// 卡片在「双排窄列」与「zashboard 整宽浮层」之间搬动时宽度会跳变：
// 搬完都要重新量一次「当前节点」这行的跑马灯状态，否则会拿旧宽度量出的
// 结论（滚/不滚）继续用，窄列够不着的名字在浮层里也可能已经放得下。
function refreshCardNowMarquee(card) {
  if (!card) return;
  refreshNowMarquee(card.querySelector('.proxy-group-now-clip'));
}

function measureMarquee(clip) {
  const text = clip.querySelector('.proxy-node-name-text, .proxy-node-server-address-text, .proxy-group-now-text, .proxy-group-name-text, .proxy-group-count-text');
  if (!text) return;
  clip.classList.remove('is-overflow');
  clip.style.removeProperty('--node-shift');
  // 还没布局（比如在收起的组里）就先不判定，等它真正可见时再量。
  // 组头「当前：」前缀固定不滚：滚动 clip 是前缀之后的独立 flex 项，
  // 它的 clientWidth 天然就是名字的可滚宽度，无需再扣前缀。
  if (!clip.clientWidth) return;
  const distance = Math.max(0, text.scrollWidth - clip.clientWidth);
  if (distance > 2) {
    clip.style.setProperty('--node-shift', `${distance + 10}px`);
    clip.classList.add('is-overflow');
  }
}

// 与 zashboard 一致：第二行是「协议类型 / 能力」，不再单独挂一枚类型徽章
function nodeTypeText(apiProxy, type) {
  const caps = apiProxy && apiProxy.udp ? (apiProxy.xudp ? 'xudp' : 'udp') : '';
  return [type, caps].filter(Boolean).join(' / ');
}

async function providerConfigPaths(_name, config) {
  let path = String(config?.path || '').trim();
  if (path) {
    if (path.startsWith('/')) return path.startsWith(`${WORKDIR}/`) ? [path] : [];
    path = path.replace(/^\.\//, '');
    if (!path || path.split('/').includes('..')) return [];
    return [`${WORKDIR}/${path}`];
  }
  // Mihomo names implicit HTTP-provider cache files by MD5(url), without extension.
  const url = String(config?.url || '').trim();
  if (!url) return [];
  const hashResult = await shell(`printf '%s' ${shq(url)} | md5sum`, { timeout: 5000 });
  const hash = String(hashResult?.stdout || '').trim().split(/\s+/)[0];
  return /^[a-f0-9]{32}$/i.test(hash) ? [`${WORKDIR}/proxies/${hash}`] : [];
}

function addProviderServerAddress(target, configs, config, proxy) {
  if (!proxy?.name || !proxy?.server) return;
  const name = String(proxy.name);
  const server = String(proxy.server);
  const entry = { server, port: proxy.port };
  target.set(name, entry);
  configs.set(name, proxy);
  // Mihomo applies provider override.additional-prefix / additional-suffix to
  // runtime node names. Index both the source name and rendered name so display
  // IP lookup survives a subscription rename override.
  const override = config?.override || {};
  const prefix = typeof override['additional-prefix'] === 'string' ? override['additional-prefix'] : '';
  const suffix = typeof override['additional-suffix'] === 'string' ? override['additional-suffix'] : '';
  const renamed = `${prefix}${name}${suffix}`;
  if (renamed !== name) { target.set(renamed, entry); configs.set(renamed, proxy); }
}

function invalidateProviderServerAddresses() {
  providerServerGeneration++;
  providerServerLoadPromise = null;
  providerServerLoaded = false;
  providerServerAddresses = new Map();
  providerProxyConfigs = new Map();
}

async function loadProviderServerAddresses(force = false) {
  if (providerServerLoadPromise) return providerServerLoadPromise;
  if (providerServerLoaded && !force) return;
  // Do not cache an empty provider-address map before the dashboard has hydrated
  // the YAML model. A proxy page opened during boot can render first; if we mark
  // that early empty read as loaded, persisted "show IP" stays blank for the session.
  if (!String(state.raw || '').trim()) return;
  const generation = providerServerGeneration;
  const loading = (async () => {
    const next = new Map();
    const configsByName = new Map();
    const providers = state.cfg?.['proxy-providers'] || {};
    await Promise.all(Object.entries(providers).map(async ([name, config]) => {
      if (config?.type === 'inline') {
        (Array.isArray(config.proxies) ? config.proxies : []).forEach(proxy => {
          addProviderServerAddress(next, configsByName, config, proxy);
        });
        return;
      }
      for (const path of await providerConfigPaths(name, config)) {
        const result = await shell(`cat -- ${shq(path)}`, { timeout: 12000 });
        if (result?.errno !== 0 || !result.stdout) continue;
        const parsed = parseConfigText(result.stdout);
        const proxies = parsed.obj?.proxies;
        if (!Array.isArray(proxies)) continue;
        proxies.forEach(proxy => {
          addProviderServerAddress(next, configsByName, config, proxy);
        });
        if (proxies.length) break;
      }
    }));
    // A core reload may invalidate this read while provider files are still being
    // read. Never let a stale pre-reload result replace the current name map.
    if (generation !== providerServerGeneration) return;
    providerServerAddresses = next;
    providerProxyConfigs = configsByName;
    providerServerLoaded = true;
  })();
  providerServerLoadPromise = loading;
  try { await loading; }
  finally { if (providerServerLoadPromise === loading) providerServerLoadPromise = null; }
}

function nodeServerAddress(name, apiProxy, cfgMap, dict = liveData?.proxies || {}, pIndex = providerIndexCache) {
  const runtimeMap = dict && typeof dict === 'object' ? dict : {};
  const runtime = runtimeMap[name] || {};
  const isGroup = Array.isArray(apiProxy?.all) || Array.isArray(runtime.all);
  // Groups do not own a server address. When IP display is enabled, show the
  // address of the selected terminal node in that group's current now-chain.
  const resolvedName = isGroup ? String(nowLeafName(name, runtimeMap, pIndex) || name) : String(name);
  const resolvedApi = isGroup
    ? (nodeMeta(resolvedName, runtimeMap, pIndex) || {})
    : (apiProxy || runtime);
  const cfg = cfgMap.get(resolvedName) || cfgMap.get(bareNodeName(resolvedName)) || {};
  const resolvedRuntime = runtimeMap[resolvedName] || {};
  const bare = bareNodeName(resolvedName);
  const provider = providerServerAddresses.get(resolvedName) || providerServerAddresses.get(bare) || {};
  const candidates = [provider.server, resolvedApi?.server, resolvedApi?.address, resolvedApi?.['server-address'], resolvedApi?.extra?.server,
    resolvedRuntime.server, resolvedRuntime.address, resolvedRuntime['server-address'], resolvedRuntime.extra?.server,
    cfg.server, cfg.address, cfg['server-address'], cfg.extra?.server];
  const server = String(candidates.find(value => typeof value === 'string' && value.trim()) || '').trim();
  if (!server) return '';
  const port = [provider.port, resolvedApi?.port, resolvedApi?.extra?.port, resolvedRuntime.port,
    resolvedRuntime.extra?.port, cfg.port, cfg.extra?.port]
    .find(value => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 65535);
  if (port == null) return server;
  const host = server.includes(':') && !server.startsWith('[') ? `[${server}]` : server;
  return `${host}:${Number(port)}`;
}

// Fill existing address rows in place when provider YAML finishes loading. Rebuilding
// the entire proxy page here used to destroy/recreate open dual-column cards, making
// them grow after the user had already opened them.
function refreshNodeServerAddressDisplay(root) {
  if (!root || !proxyPrefs.showNodeIP) return;
  const dict = liveData?.proxies || {};
  const cfgMap = cfgProxyMap();
  root.querySelectorAll('.proxy-node').forEach(nodeEl => {
    const addressEl = nodeEl.querySelector('.proxy-node-server-address');
    const addressText = addressEl?.querySelector('.proxy-node-server-address-text');
    if (!addressEl || !addressText) return;
    const name = nodeEl.dataset.proxyNode || '';
    const address = nodeServerAddress(name, nodeMeta(name, dict, providerIndexCache), cfgMap, dict, providerIndexCache);
    addressText.textContent = address || '\u00a0';
    addressEl.title = address ? `服务器地址：${address}` : '';
    addressEl.classList.toggle('is-loading', !address);
    observeMarqueeClip(addressEl);
  });
}

function nodeConfigFor(name, fallback) {
  const exact = cfgProxyMap().get(name) || providerProxyConfigs.get(name);
  if (exact && typeof exact === 'object') return exact;
  // Provider runtime names may be prefixed (provider/node), while the local YAML
  // and provider cache can be indexed under either spelling. Never fall back to a
  // strategy-group API object here: it contains `all`/`now`, not the selected node.
  const matches = [...providerProxyConfigs.entries()].filter(([key, config]) =>
    config && typeof config === 'object' && key.endsWith('/' + String(name)));
  if (matches.length === 1) return matches[0][1];
  const candidate = fallback && typeof fallback === 'object' ? fallback : null;
  return candidate && !Array.isArray(candidate.all) ? candidate : null;
}

function selectedLeafForGroup(groupName, dict = liveData?.proxies || {}, pIndex = providerIndexCache) {
  let name = String(dict?.[groupName]?.now || '');
  const seen = new Set([String(groupName)]);
  for (let i = 0; name && i < 16 && !seen.has(name); i++) {
    seen.add(name);
    const meta = nodeMeta(name, dict, pIndex);
    if (!meta || !Array.isArray(meta.all)) return { name, meta };
    const next = String(meta.now || '');
    if (!next || next === name) return { name, meta };
    name = next;
  }
  return name ? { name, meta: nodeMeta(name, dict, pIndex) } : { name: '', meta: null };
}

function proxyConfigYaml(config) {
  const yaml = globalThis.jsyaml;
  if (!config || !yaml?.dump) return '';
  return yaml.dump([config], { lineWidth: -1, noRefs: true, sortKeys: false });
}

function proxyConfigUri(config) {
  if (!config?.server || !config?.port) return '';
  const name = encodeURIComponent(String(config.name || 'Node'));
  const server = String(config.server).includes(':') && !String(config.server).startsWith('[')
    ? `[${config.server}]` : String(config.server);
  const port = Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
  const b64 = value => btoa(String.fromCharCode(...new TextEncoder().encode(value)));
  const q = value => encodeURIComponent(String(value));
  const type = String(config.type || '').toLowerCase();
  if (type === 'ss' && config.cipher && config.password) {
    return `ss://${b64(`${config.cipher}:${config.password}`)}@${server}:${port}#${name}`;
  }
  if (type === 'trojan' && config.password) {
    const params = new URLSearchParams();
    if (config.sni) params.set('sni', config.sni);
    if (config.network && config.network !== 'tcp') params.set('type', config.network);
    return `trojan://${q(config.password)}@${server}:${port}${params.size ? `?${params}` : ''}#${name}`;
  }
  if (type === 'vless' && config.uuid) {
    const params = new URLSearchParams({ encryption: 'none', type: config.network || 'tcp' });
    if (config.tls || config['client-fingerprint']) params.set('security', config.tls ? 'tls' : 'reality');
    if (config.sni) params.set('sni', config.sni);
    if (config.flow) params.set('flow', config.flow);
    return `vless://${q(config.uuid)}@${server}:${port}?${params}#${name}`;
  }
  if (type === 'vmess' && config.uuid) {
    const payload = { v: '2', ps: config.name || 'Node', add: config.server, port, id: config.uuid,
      aid: config.alterId ?? 0, net: config.network || 'tcp', type: config.network === 'ws' ? 'none' : 'none', tls: config.tls ? 'tls' : '' };
    return `vmess://${b64(JSON.stringify(payload))}`;
  }
  if (type === 'http' || type === 'socks5') {
    const auth = config.username ? `${q(config.username)}${config.password ? `:${q(config.password)}` : ''}@` : '';
    return `${type}://${auth}${server}:${port}#${name}`;
  }
  if (type === 'hysteria2' && config.password) {
    const params = new URLSearchParams();
    if (config.sni) params.set('sni', config.sni);
    if (config.obfs && config['obfs-password']) { params.set('obfs', config.obfs); params.set('obfs-password', config['obfs-password']); }
    return `hysteria2://${q(config.password)}@${server}:${port}/?${params}#${name}`;
  }
  return '';
}

async function shareProxyText(title, text) {
  if (!text) { uiToast('此节点没有可分享的配置'); return; }
  if (navigator.share) {
    try { await navigator.share({ title, text }); return; }
    catch (err) { if (err?.name === 'AbortError') return; }
  }
  await copyText(text);
  uiToast('内容已复制');
}

function openProxyActionSheet(title, ...children) {
  const closeBase = openSheet(title, ...children);
  const sheet = document.getElementById('sheet');
  const mask = document.getElementById('sheetMask');
  sheet?.classList.add('proxy-action-overlay');
  mask?.classList.add('proxy-action-overlay');
  const clearOverlayClass = () => {
    sheet?.classList.remove('proxy-action-overlay');
    mask?.classList.remove('proxy-action-overlay');
  };
  const close = () => { clearOverlayClass(); closeBase(); };
  if (sheet && mask && typeof MutationObserver !== 'undefined') {
    const cleanup = new MutationObserver(() => {
      if (sheet.hidden) { clearOverlayClass(); cleanup.disconnect(); }
    });
    cleanup.observe(sheet, { attributes: true, attributeFilter: ['hidden'] });
  }
  if (mask) mask.onclick = close;
  close.isCurrent = closeBase.isCurrent;
  close.isInCurrentStack = closeBase.isInCurrentStack;
  Object.defineProperty(close, 'onClose', {
    get: () => closeBase.onClose,
    set: callback => { closeBase.onClose = callback; },
  });
  return close;
}

const SPEED_TEST_PREF_KEY = 'proxy-speed-test-settings';
const SPEED_TEST_CUSTOM_KEY = 'proxy-speed-test-custom-providers';
const SPEED_TEST_OVERRIDE_KEY = 'proxy-speed-test-provider-overrides';
const SPEED_TEST_PROVIDERS = {
  'unicom-free': { name: '联通公免', downloadUrl: 'https://m1.ad.10010.com/small_video/uploadImg/1598021193891.jpg' },
  cachefly: { name: 'Cachefly', downloadUrl: 'https://web1.cachefly.net/speedtest/downloading' },
  cloudflare: {
    name: 'Cloudflare Speed',
    downloadUrl: 'https://speed.cloudflare.com/__down?bytes=99614720',
    uploadUrl: 'https://speed.cloudflare.com/__up',
  },
  'steam-akamai': { name: 'Steam Akamai', downloadUrl: 'https://cdn.akamai.steamstatic.com/steam/apps/1063730/extras/NW_Sword_Sorcery_2.gif' },
  'steam-cloudflare': { name: 'Steam Cloudflare', downloadUrl: 'https://cdn.cloudflare.steamstatic.com/steam/apps/1063730/extras/NW_Sword_Sorcery_2.gif' },
  'microsoft-akamai': { name: 'Microsoft Akamai', downloadUrl: 'https://img-prod-cms-rt-microsoft-com.akamaized.net/cms/api/am/imageFileData/RW16Ptm' },
};
function readStoredSpeedProviders(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || (key === SPEED_TEST_CUSTOM_KEY ? '[]' : '{}'));
    if (key === SPEED_TEST_CUSTOM_KEY) return Array.isArray(value) ? value.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.downloadUrl === 'string') : [];
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return key === SPEED_TEST_CUSTOM_KEY ? [] : {}; }
}
function allSpeedTestProviders() {
  const custom = readStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY);
  const overrides = readStoredSpeedProviders(SPEED_TEST_OVERRIDE_KEY);
  return { ...SPEED_TEST_PROVIDERS, ...overrides, ...Object.fromEntries(custom.map(item => [item.id, item])) };
}
function writeStoredSpeedProviders(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* storage may be disabled */ }
}
function openSpeedProviderEditor(existing, onSave) {
  const name = h('input', { type: 'text', value: existing?.name || '', placeholder: '测速地址名称', maxlength: '40' });
  const download = h('input', { type: 'url', value: existing?.downloadUrl || '', placeholder: '下载测速 URL（https://…）', inputmode: 'url' });
  const upload = h('input', { type: 'url', value: existing?.uploadUrl || '', placeholder: '可选：上传测速 URL（https://…）', inputmode: 'url' });
  const close = openChildSheet(existing ? '编辑测速地址' : '添加自定义测速地址',
    h('div', { class: 'proxy-speed-provider-form' },
      h('label', { class: 'proxy-speed-provider-field' }, h('span', { text: '名称' }), name),
      h('label', { class: 'proxy-speed-provider-field' }, h('span', { text: '下载 URL' }), download),
      h('label', { class: 'proxy-speed-provider-field' }, h('span', { text: '上传 URL（选填）' }), upload)),
    h('div', { class: 'proxy-action-menu-actions' },
      h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
      h('button', { class: 'btn block pri', text: '保存', onclick: () => {
        const cleanName = name.value.trim();
        const cleanDownload = download.value.trim();
        const cleanUpload = upload.value.trim();
        const validHttp = (value) => { try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch (_) { return false; } };
        if (!cleanName || !validHttp(cleanDownload) || (cleanUpload && !validHttp(cleanUpload))) {
          uiToast('请填写名称和有效的 HTTP(S) 下载地址，上传地址可选'); return;
        }
        onSave({ name: cleanName, downloadUrl: cleanDownload, uploadUrl: cleanUpload });
        close();
      } })));
}
function readSpeedTestPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(SPEED_TEST_PREF_KEY) || '{}');
    return {
      unit: saved.unit === 'MB/s' ? 'MB/s' : 'Mbps',
      mode: saved.mode === 'upload' ? 'upload' : 'download',
      provider: Object.hasOwn(allSpeedTestProviders(), saved.provider) ? saved.provider : 'unicom-free',
      threads: Math.max(1, Math.min(32, Number(saved.threads) || 8)),
      limitMB: ['100', '300', '500', '1024', '0'].includes(String(saved.limitMB)) ? String(saved.limitMB) : '100',
    };
  } catch (_) { return { unit: 'Mbps', provider: 'unicom-free', threads: 8, limitMB: '100' }; }
}
function saveSpeedTestPrefs(prefs) {
  try { localStorage.setItem(SPEED_TEST_PREF_KEY, JSON.stringify(prefs)); } catch (_) { /* storage may be disabled */ }
}

async function runProxySpeedTest() {
  const prefs = readSpeedTestPrefs();
  const result = h('div', { class: 'proxy-speed-result', text: '就绪，点击开始测速' });
  const settings = h('div', { class: 'proxy-speed-settings' });
  const mode = selectCtl([['download', '下载测速'], ['upload', '上传测速']], prefs.mode, { title: '测速方向' });
  const unit = selectCtl([['Mbps', 'Mbps'], ['MB/s', 'MB/s']], prefs.unit, { title: '测速单位' });
  const providerOptions = (direction) => Object.entries(allSpeedTestProviders())
    .filter(([, item]) => direction !== 'upload' || item.uploadUrl)
    .map(([id, item]) => [id, item.name]);
  let provider;
  const threads = selectCtl(Array.from({ length: 32 }, (_, i) => [String(i + 1), `${i + 1} 线程`]), String(prefs.threads), { title: '并发线程数' });
  const limit = selectCtl([['100', '100 MB'], ['300', '300 MB'], ['500', '500 MB'], ['1024', '1024 MB'], ['0', '无限制']], prefs.limitMB, { title: '数据量' });
  const limitLabel = h('span', { text: prefs.mode === 'upload' ? '上传量' : '下载量' });
  for (const select of [mode, unit, threads, limit]) {
    select.classList.add('proxy-speed-select');
    select.setAttribute('aria-label', select === mode ? '测速方向' : select === unit ? '速度单位' : select === threads ? '并发线程数' : '下载量');
  }
  const savePrefs = () => {
    prefs.mode = mode.value === 'upload' ? 'upload' : 'download';
    prefs.unit = unit.value === 'MB/s' ? 'MB/s' : 'Mbps';
    prefs.provider = provider.value;
    prefs.threads = Math.max(1, Math.min(32, Number(threads.value) || 1));
    prefs.limitMB = limit.value;
    saveSpeedTestPrefs(prefs);
  };
  const persistProvider = (id, updated) => {
    const custom = id.startsWith('custom-');
    if (custom) {
      const list = readStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY).map(item => item.id === id ? { ...item, ...updated } : item);
      writeStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY, list);
    } else {
      const overrides = readStoredSpeedProviders(SPEED_TEST_OVERRIDE_KEY);
      overrides[id] = { ...allSpeedTestProviders()[id], ...updated };
      writeStoredSpeedProviders(SPEED_TEST_OVERRIDE_KEY, overrides);
    }
  };
  const addCustomProvider = () => {
    closeSelPop();
    openSpeedProviderEditor(null, (updated) => {
      const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const list = readStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY);
      list.push({ id, ...updated }); writeStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY, list);
      provider.setOptions(providerOptions(mode.value)); provider.value = id; savePrefs();
    });
  };
  provider = selectCtl(providerOptions(prefs.mode), prefs.provider, {
    title: '测速地址',
    popupAction: () => h('button', { type: 'button', class: 'proxy-speed-add-provider proxy-speed-add-provider-icon', title: '添加自定义测速地址', 'aria-label': '添加自定义测速地址', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>', onclick: addCustomProvider }),
    optionActions: (id) => {
      const edit = h('button', { type: 'button', class: 'proxy-speed-provider-action', text: '编辑', onclick: () => {
        closeSelPop();
        const current = allSpeedTestProviders()[id];
        openSpeedProviderEditor(current, (updated) => {
          persistProvider(id, updated);
          const choices = providerOptions(mode.value);
          provider.setOptions(choices);
          if (!choices.some(([choiceId]) => choiceId === provider.value)) provider.value = choices[0]?.[0] || '';
          savePrefs();
        });
      } });
      const actions = [edit];
      if (id.startsWith('custom-')) actions.push(h('button', { type: 'button', class: 'proxy-speed-provider-action delete', text: '删除', onclick: () => {
        closeSelPop();
        writeStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY, readStoredSpeedProviders(SPEED_TEST_CUSTOM_KEY).filter(item => item.id !== id));
        const choices = providerOptions(mode.value);
        provider.setOptions(choices);
        if (provider.value === id || !choices.some(([choiceId]) => choiceId === provider.value)) provider.value = choices[0]?.[0] || '';
        savePrefs();
      } }));
      return actions;
    },
  });
  if (!providerOptions(prefs.mode).some(([id]) => id === provider.value)) provider.value = providerOptions(prefs.mode)[0]?.[0] || '';
  provider.classList.add('proxy-speed-select');
  provider.setAttribute('aria-label', '测速地址');
  const providerRow = h('label', { class: 'proxy-speed-setting-row' }, h('span', { text: '测速地址' }), provider);
  mode.addEventListener('change', () => {
    limitLabel.textContent = mode.value === 'upload' ? '上传量' : '下载量';
    const choices = providerOptions(mode.value);
    provider.setOptions(choices);
    if (!choices.some(([id]) => id === provider.value)) provider.value = choices[0]?.[0] || '';
    savePrefs();
  });
  for (const select of [unit, provider, threads, limit]) select.addEventListener('change', savePrefs);
  settings.append(
    h('label', { class: 'proxy-speed-setting-row' }, h('span', { text: '测速方向' }), mode),
    providerRow,
    h('label', { class: 'proxy-speed-setting-row' }, h('span', { text: '速度单位' }), unit),
    h('label', { class: 'proxy-speed-setting-row' }, h('span', { text: '多线程数量' }), threads),
    h('label', { class: 'proxy-speed-setting-row' }, limitLabel, limit),
  );
  const heading = h('div', { class: 'proxy-speed-heading' }, h('h3', { text: '网速测试' }));
  let controller = null;
  let speedTaskPrefix = '';
  let speedTaskCount = 0;
  const cancelSpeedTest = () => {
    controller?.abort();
    if (speedTaskPrefix) {
      const prefix = speedTaskPrefix, count = speedTaskCount;
      speedTaskPrefix = ''; speedTaskCount = 0;
      void cmdline(`speed-cancel-batch ${prefix} ${count}`, { timeout: 5000 });
    }
  };
  const start = h('button', { class: 'btn block pri', text: '开始测速' });
  const stop = h('button', { class: 'btn block', text: '停止', disabled: true });
  const close = openProxyActionSheet('', h('div', { class: 'proxy-speed-panel' }, heading, settings, result),
    h('div', { class: 'proxy-action-menu-actions' }, start, stop,
      h('button', { class: 'btn block', text: '关闭', onclick: () => close() })));
  // 抓条下滑、点遮罩、按 Esc 与显式关闭统一中止正在进行的网络请求。
  close.onClose = cancelSpeedTest;
  stop.addEventListener('click', () => {
    cancelSpeedTest();
    result.textContent = '正在停止测速…';
  });
  start.addEventListener('click', async () => {
    if (controller) return;
    savePrefs();
    controller = new AbortController();
    const currentTaskToken = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const currentController = controller;
    start.disabled = true; stop.disabled = false;
    const speedProvider = allSpeedTestProviders()[prefs.provider];
    const isUpload = prefs.mode === 'upload';
    if (!speedProvider || (isUpload && !speedProvider.uploadUrl)) {
      result.textContent = isUpload ? '当前测速地址不支持上传，请选择 Cloudflare Speed' : '请选择测速地址';
      controller = null; start.disabled = false; stop.disabled = true;
      return;
    }
    const curlFallback = !isUpload && prefs.provider.startsWith('custom-');
    const workerCount = prefs.threads;
    // 不限制自定义地址的线程数；停止时用一次 speed-cancel-batch 批量杀掉整组 curl，
    // 同时中止各执行桥请求，不再为取消逐个占用 CGI 连接。
    if (curlFallback) { speedTaskPrefix = currentTaskToken; speedTaskCount = workerCount; }
    result.textContent = `连接 ${speedProvider.name} · ${isUpload ? '上传' : '下载'} · ${workerCount} 线程…`;
    const onPageHide = () => cancelSpeedTest();
    const onVisibilityChange = () => { if (document.hidden) cancelSpeedTest(); };
    window.addEventListener('pagehide', onPageHide, { once: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    const started = performance.now(); let bytes = 0; let lastPaint = 0;
    const targetBytes = prefs.limitMB === '0' ? Infinity : Number(prefs.limitMB) * 1024 * 1024;
    const chunkBytes = isUpload ? 1024 * 1024 : 8 * 1024 * 1024;
    const paint = (final = false) => {
      const seconds = Math.max((performance.now() - started) / 1000, .001);
      const mbps = bytes * 8 / seconds / 1e6;
      const value = prefs.unit === 'MB/s' ? mbps / 8 : mbps;
      const suffix = prefs.unit === 'MB/s' ? 'MB/s' : 'Mbps';
      result.textContent = `${final ? '完成' : `已${isUpload ? '上传' : '下载'}`} ${(bytes / 1048576).toFixed(2)} MiB · ${value.toFixed(2)} ${suffix}${final ? ` · ${seconds.toFixed(1)} 秒` : ''}`;
    };
    const perWorkerTarget = targetBytes === Infinity ? Infinity : Math.ceil(targetBytes / workerCount);
    const worker = async (index) => {
      const workerTaskToken = `${currentTaskToken}${index.toString(16)}`;
      let workerBytes = 0;
      while (!currentController.signal.aborted && workerBytes < perWorkerTarget) {
        const remaining = perWorkerTarget === Infinity ? chunkBytes : Math.min(chunkBytes, perWorkerTarget - workerBytes);
        const nonce = `${Date.now()}-${index}-${Math.random()}`;
        if (isUpload) {
          const payload = new Uint8Array(remaining);
          for (let offset = 0; offset < payload.length; offset += 65536) {
            crypto.getRandomValues(payload.subarray(offset, Math.min(offset + 65536, payload.length)));
          }
          const uploadUrl = `${speedProvider.uploadUrl}?${speedProvider.uploadQuery ? `${speedProvider.uploadQuery}&` : ''}nonce=${nonce}`;
          const response = await fetch(uploadUrl, { method: 'POST', body: payload, cache: 'no-store', signal: currentController.signal });
          if (!response.ok) throw new Error(`HTTP ${response.status || '无响应'}`);
          await response.arrayBuffer();
          bytes += payload.byteLength;
          workerBytes += payload.byteLength;
        } else {
          const query = speedProvider.downloadSizeParam
            ? `${speedProvider.downloadQuery ? `${speedProvider.downloadQuery}&` : ''}${speedProvider.downloadSizeParam}=${remaining}&`
            : '';
          // 固定文件节点可能校验原始路径或不接受未知查询参数；cache:no-store
          // 已负责避免缓存，只有明确配置 size 参数的端点才需要拼接查询字符串。
          const testUrl = query
            ? `${speedProvider.downloadUrl}${speedProvider.downloadUrl.includes('?') ? '&' : '?'}${query}`
            : speedProvider.downloadUrl;
          let response = null;
          try {
            response = await fetch(testUrl, { cache: 'no-store', signal: currentController.signal });
            if (!response.ok || !response.body) throw new Error(`HTTP ${response.status || '无响应'}`);
          } catch (error) {
            if (!prefs.provider.startsWith('custom-') || currentController.signal.aborted || error?.name === 'AbortError') throw error;
            // 用户自定义地址可能没有 CORS 响应头。经本机执行桥用 curl 测指定 Range，
            // 只丢弃到 /dev/null，不把整份 ROM 下载进 WebView；站点不支持 Range 时明确失败。
            const fallback = await cmdline(`speed-fetch ${shq(testUrl)} ${workerBytes} ${remaining} ${workerTaskToken}`, { timeout: 45000, signal: currentController.signal });
            if (currentController.signal.aborted) throw new DOMException('测速已停止', 'AbortError');
            const measured = String(fallback?.stdout || '').trim().match(/^(\d+)\s+([\d.]+)\s+(\d{3})$/);
            if (!measured || Number(measured[1]) <= 0 || Number(measured[3]) < 200 || Number(measured[3]) >= 400) {
              throw new Error(String(fallback?.stderr || '自定义测速地址不可访问或不支持 Range 请求').trim());
            }
            const received = Number(measured[1]);
            bytes += received;
            // 200 表示站点忽略 Range（或整份对象小于请求段）；短段也意味着已到文件尾，避免重复下载小文件。
            workerBytes = Number(measured[3]) === 200 || received < remaining ? perWorkerTarget : workerBytes + received;
            const now = performance.now();
            if (now - lastPaint > 200) { paint(); lastPaint = now; }
            continue;
          }
          const reader = response.body.getReader();
          while (!currentController.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            workerBytes += value.byteLength;
            if (workerBytes >= perWorkerTarget) { await reader.cancel(); break; }
            const now = performance.now();
            if (now - lastPaint > 200) { paint(); lastPaint = now; }
          }
        }
        const now = performance.now();
        if (now - lastPaint > 200) { paint(); lastPaint = now; }
      }
    };
    try {
          await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));
      if (bytes) paint(true);
      else if (currentController.signal.aborted) result.textContent = '测速已停止';
    } catch (error) {
      currentController.abort();
      result.textContent = error?.name === 'AbortError' ? (bytes ? '测速已停止' : '测速超时或已停止') : `测速失败：${error?.message || error}`;
    } finally {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (speedTaskPrefix === currentTaskToken) { speedTaskPrefix = ''; speedTaskCount = 0; }
      controller = null; start.disabled = false; stop.disabled = true;
    }
  });
}

async function runProxyConnectivityTest() {
  const targets = [
    ['Baidu', 'https://www.baidu.com/'],
    ['Cloudflare', 'https://www.cloudflare.com/cdn-cgi/trace'],
    ['Google', 'https://www.google.com/generate_204'],
    ['GitHub', 'https://github.com/'],
    ['YouTube', 'https://www.youtube.com/generate_204'],
    ['Reddit', 'https://www.reddit.com/robots.txt'],
  ];
  const rows = new Map(targets.map(([label]) => [label, h('div', { class: 'note', text: `${label}：检测中…` })]));
  const refresh = h('button', {
    type: 'button', class: 'proxy-connectivity-refresh', title: '刷新连通性测试', 'aria-label': '刷新连通性测试',
    html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9a7 7 0 0 1 11.55-2.6L20 12M4 12l2.85 5.6A7 7 0 0 0 18.4 15"/></svg>',
  });
  const heading = h('div', { class: 'proxy-connectivity-heading' }, h('h3', { text: '连通性测试' }), refresh);
  let busy = false;
  const results = h('div', { class: 'proxy-connectivity-results' }, ...rows.values());
  const close = openProxyActionSheet('', h('div', { class: 'proxy-connectivity-panel' }, heading, results),
    h('div', { class: 'proxy-action-menu-actions' }, h('button', { class: 'btn block', text: '关闭', onclick: () => close() })));
  const checkAll = async () => {
    if (busy) return;
    busy = true; refresh.disabled = true; refresh.classList.add('is-refreshing');
    rows.forEach((row, label) => { row.textContent = `${label}：检测中…`; });
    try {
      await Promise.all(targets.map(async ([label, url]) => {
        const started = performance.now();
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 9000);
        try {
          await fetch(`${url}${url.includes('?') ? '&' : '?'}_=${Date.now()}`, { mode: 'no-cors', cache: 'no-store', signal: abort.signal });
          rows.get(label).textContent = `${label}：可连接 · ${(performance.now() - started).toFixed(0)} ms`;
        } catch (error) {
          rows.get(label).textContent = `${label}：${error?.name === 'AbortError' ? '超时' : '连接失败'}`;
        } finally { clearTimeout(timer); }
      }));
    } finally {
      busy = false; refresh.disabled = false; refresh.classList.remove('is-refreshing');
    }
  };
  refresh.addEventListener('click', () => { void checkAll(); });
  void checkAll();
}

// 节点纯净度：出口 IP 仍由 api.ip.sb 取得；纯净度数据与报告都来自 ip.net.coffee 的同源 JSON 接口
// （与评分页同一份实时数据）。接口经本机 CGI fetch-url 请求，因为 WebView 直连会被站点拦截。
// 报告按评分页的分组逐项排列；ip.net.coffee 禁止 iframe 嵌入，所以不做内嵌页面。
const PURITY_SITE = 'https://ip.net.coffee';
const PURITY_RPKI_LABEL = { valid: 'Valid（合法）', invalid: 'Invalid（疑似劫持）', notfound: 'NotFound（无 ROA 覆盖）' };
const purityText = (v) => (v === null || v === undefined || v === '' ? '—' : String(v));
const purityYesNo = (v) => (v === true ? '是' : v === false ? '否' : '—');
const purityDate = (ts) => (ts ? new Date(Number(ts) * 1000).toLocaleDateString('zh-CN') : '—');
const purityPlace = (...parts) => parts.filter(Boolean).join(' ') || '—';

// DNSBL 黑名单（/api/ip/dnsbl/<ip>）：status=nxdomain 为未列入，rcode2 等为该检测源未能应答
function buildDnsblSection(dn) {
  if (!dn || !Array.isArray(dn.results)) return { title: 'DNSBL 黑名单', rows: [['—', '暂无数据']] };
  const listed = Number(dn.listed || 0);
  const checked = Number(dn.checked || dn.results.length);
  const rows = [['检测结果', `${checked} 家检测源，${listed} 家列入黑名单`]];
  for (const r of dn.results) {
    const value = r.listed
      ? `已列入（${purityText(r.category)}${r.codes?.length ? ` · ${r.codes.join(',')}` : ''}）`
      : r.status === 'nxdomain' ? '纯净' : `未能查询（${purityText(r.status)}）`;
    rows.push([`${purityText(r.engine)} · ${purityText(r.category)}`, `${value}${r.ms != null ? ` · ${r.ms} ms` : ''}`]);
  }
  return { title: 'DNSBL 黑名单', rows };
}
// BGP 路由拓扑（/api/ip/bgp/<ip>）：直接上游 + 二级上游（按占比取前 6）
function buildBgpSection(bg) {
  if (!bg || !bg.prefix) return { title: 'BGP 路由拓扑', rows: [['—', '暂无数据']] };
  const pct = (v) => (v != null ? `${v}%` : '—');
  const rows = [
    ['所属前缀', purityText(bg.prefix)],
    ['观测路径', purityText(bg.paths)],
    ...(Array.isArray(bg.origins) ? bg.origins : []).map((o) => ['源 AS', `AS${purityText(o.asn)} ${purityText(o.name)}`]),
    ...(Array.isArray(bg.upstreams) ? bg.upstreams : []).map((u) =>
      [`直接上游 AS${purityText(u.asn)}`, `${purityText(u.name)} · ${pct(u.share)}${u.tier1 ? ' · Tier 1' : ''}`]),
    ...(Array.isArray(bg.second) ? bg.second : []).slice(0, 6).map((u) =>
      [`二级上游 AS${purityText(u.asn)}`, `${purityText(u.name)} · 经 AS${purityText(u.via)} · ${pct(u.share)}`]),
  ];
  return { title: 'BGP 路由拓扑', rows };
}
// 把接口 JSON 按评分页的分组整理成 [{ title, rows: [[标签, 值]] }]
function buildPurityReportSections(d, extra = {}) {
  const regCode = String(d.registered_country_code || '').toLowerCase();
  const geoCode = String(d.countryCode || '').toLowerCase();
  const origin = regCode && geoCode && regCode !== geoCode
    ? `广播 IP（注册于 ${d.registered_country || regCode.toUpperCase()}）` : '原生 IP';
  const ipType = d.isResidential === true ? '住宅 IP' : d.is_datacenter === true ? '机房 IP' : '非住宅 IP';
  const threats = Array.isArray(d.intelligence?.threats) ? d.intelligence.threats : [];
  const ai = d.ai_verdict;
  const geo = Array.isArray(d.geo_sources) ? d.geo_sources : [];
  const related = Array.isArray(d.related_domains) ? d.related_domains : [];
  const neighbors = Array.isArray(d.dc_neighbors) ? d.dc_neighbors : [];
  const asnHist = Array.isArray(d.asn_history) ? d.asn_history : [];
  const companyHist = Array.isArray(d.company_history) ? d.company_history : [];
  const locHist = Array.isArray(d.location_history) ? d.location_history : [];
  const sections = [
    { title: 'IP 概览', rows: [
      ['IP', purityText(d.ip)],
      ['网段', purityText(d.cidr)],
      ['归属', purityPlace(d.country, d.region, d.city)],
      ['IP 来源', origin],
      ['IP 属性', ipType],
      ['运营商类型', purityText(d.company_type)],
      ['服务商', purityText(d.isp || d.company_name)],
      ['机房名称', purityText(d.datacenter_name)],
      ['AI 判定', ai ? `${purityText(ai.label)}（置信度 ${purityText(ai.confidence)}%）` : '—'],
    ] },
    { title: 'ASN / 运营商', rows: [
      ['ASN', d.asn ? `AS${d.asn}` : '—'],
      ['ASN 归属', purityText(d.asOrganization)],
      ['ASN 名称', purityText(d.asname)],
      ['ASN 类型', purityText(d.asn_kind)],
      ['预估带宽', purityText(d.asn_tbps)],
      ['ASN IPv4 总量', d.asn_ipv4_count ? Number(d.asn_ipv4_count).toLocaleString('zh-CN') : '—'],
      ['ASN 注册日期', purityText(d.asn_allocated)],
      ['企业信息', purityText(d.company_name)],
    ] },
    { title: '技术指标', rows: [
      ['Bogon（非公网段）', purityYesNo(d.is_bogon)],
      ['反向 DNS', purityText(d.rdns)],
      ['RPKI 状态', PURITY_RPKI_LABEL[String(d.rpki_status || '').toLowerCase()] || purityText(d.rpki_status)],
      ['Reddit 屏蔽', purityYesNo(d.reddit_blocked)],
    ] },
    { title: '纯净度与风险', rows: [
      ['纯净度', d.trust_score != null ? `${d.trust_score} / 100` : '—'],
      ['滥用等级', purityText(d.intelligence?.abuser_level)],
      ['滥用分数', purityText(d.abuser_score)],
      ['威胁情报', threats.length ? threats.join('、') : '未发现'],
      ['VPN', purityYesNo(d.is_vpn)],
      ['代理', purityYesNo(d.is_proxy)],
      ['Tor', purityYesNo(d.is_tor)],
      ['爬虫 / 机器人', purityYesNo(d.is_crawler)],
      ['滥用记录', purityYesNo(d.is_abuser)],
      ['移动网络', purityYesNo(d.is_mobile)],
    ] },
    { title: '地理位置（多源）', rows: geo.length
      ? geo.map((g) => [`来源 ${purityText(g.src)}`, purityPlace(g.country, g.region, g.city)
        + (g.lat != null && g.lon != null ? `（${g.lat}, ${g.lon}）` : '')])
      : [['—', '暂无']] },
    { title: '关联信息', rows: [
      ['关联域名', related.length ? related.join('、') : '暂未发现'],
      ...asnHist.map((x) => [`ASN 历史 ${purityDate(x.seen_at)}`, `AS${purityText(x.asn)} ${purityText(x.asn_org)}`]),
      ...companyHist.map((x) => [`企业历史 ${purityDate(x.seen_at)}`, `${purityText(x.company_name)}（${purityText(x.company_type)}）`]),
      ...locHist.map((x) => [`位置历史 ${purityDate(x.seen_at)}`, purityPlace(x.country, x.region, x.city)]),
    ] },
  ];
  const geoAt = sections.findIndex((x) => x.title === '地理位置（多源）');
  sections.splice(geoAt, 0, buildDnsblSection(extra.dnsbl), buildBgpSection(extra.bgp));
  if (neighbors.length) {
    sections.push({ title: '同机房邻居', rows: neighbors.map((x) => [
      purityText(x.ip),
      `${purityText(x.company)}${x.city ? ` · ${x.city}` : ''}`,
    ]) });
  }
  return sections;
}

async function runProxyPurityCheck() {
  const body = h('div', { class: 'note', text: '正在查询出口 IP 与纯净度…' });
  const close = openProxyActionSheet('纯净度检测', body, h('div', { class: 'proxy-action-menu-actions' },
    h('button', { class: 'btn block', text: '关闭', onclick: () => close() })));
  try {
    const response = await fetch(`https://api.ip.sb/geoip?_=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`出口 IP 查询 HTTP ${response.status}`);
    const info = await response.json();
    if (!info?.ip) throw new Error('未取得出口 IP');
    const ip = String(info.ip);

    // 纯净度数据：查询的就是出口 IP 本身，返回里的 ip 必须与之一致才采用。失败时仍展示基础出口信息。
    let data = null;
    try {
      const result = await cmdline(`fetch-url ${shq(`${PURITY_SITE}/api/ip/lookup/${encodeURIComponent(ip)}`)}`, { timeout: 20000 });
      const parsed = parseJsonLoose(result?.stdout || '');
      if (parsed && String(parsed.ip) === ip) data = parsed;
    } catch (_) { /* 纯净度不可用时仍展示基础出口信息 */ }

    const asn = data?.asn ? `AS${data.asn}${data.asOrganization ? ` · ${data.asOrganization}` : ''}`
      : (info.asn ? (/^AS/i.test(String(info.asn)) ? info.asn : `AS${info.asn}`) : '暂无数据');
    const location = [data?.country || info.country, data?.region || info.region, data?.city || info.city]
      .filter(Boolean).join(' ') || '未知';
    const regCode = String(data?.registered_country_code || '').toLowerCase();
    const geoCode = String(data?.countryCode || '').toLowerCase();
    const origin = !data ? '暂无数据'
      : (regCode && geoCode && regCode !== geoCode)
        ? `广播 IP（注册于 ${data.registered_country || regCode.toUpperCase()}）` : '原生 IP';
    const ipType = !data ? '暂无数据'
      : data.isResidential === true ? '住宅 IP'
        : data.is_datacenter === true ? '机房 IP' : '非住宅 IP';
    const score = data ? Number(data.trust_score) : NaN;
    const purity = Number.isFinite(score) ? `${score} / 100` : '暂无数据';
    const risks = data ? [data.is_vpn && 'VPN', data.is_proxy && '代理', data.is_tor && 'Tor'].filter(Boolean) : [];
    const riskText = !data ? '暂无数据' : risks.length ? risks.join(' · ') : '未检测到';
    const abuseText = !data ? '暂无数据' : data.is_abuser ? '有滥用记录' : '未发现';
    const summaryRows = [
      ['IP', ip],
      ['ASN', asn],
      ['位置', location],
      ['IP来源', origin],
      ['IP属性', ipType],
      ['纯净度', purity],
      ['代理/VPN/Tor', riskText],
      ['滥用记录', abuseText],
    ];
    const rowsEl = (rows) => rows.map(([label, value]) =>
      h('div', { class: 'proxy-purity-row' },
        h('span', { class: 'proxy-purity-label', text: label }),
        h('span', { class: 'proxy-purity-value', text: String(value) })));
    const summaryNodes = [
      h('div', { class: 'note proxy-purity-report' }, ...rowsEl(summaryRows)),
      h('button', { class: 'btn sm', text: '打开 IP 详细报告', style: 'margin-top:10px', onclick: () => openReport(ip, data) }),
    ];
    const showSummary = () => body.replaceChildren(...summaryNodes);
    const backBtn = () => h('button', { class: 'btn sm', text: '返回纯净度摘要', style: 'margin-bottom:10px', onclick: showSummary });
    async function openReport(targetIp, known) {
      body.replaceChildren(backBtn(), h('div', { class: 'note', text: '正在加载报告…' }));
      try {
        const fetchApi = async (kind) => {
          try {
            const r = await cmdline(`fetch-url ${shq(`${PURITY_SITE}/api/ip/${kind}/${encodeURIComponent(targetIp)}`)}`, { timeout: 30000 });
            return parseJsonLoose(r?.stdout || '') || null;
          } catch (_) { return null; }
        };
        const [d, dnsbl, bgp] = await Promise.all([
          known ? Promise.resolve(known) : fetchApi('lookup'),
          fetchApi('dnsbl'),
          fetchApi('bgp'),
        ]);
        if (!d || String(d.ip) !== String(targetIp)) throw new Error('未取得报告数据');
        body.replaceChildren(backBtn(), ...buildPurityReportSections(d, { dnsbl, bgp }).map((sec) =>
          h('div', { class: 'note proxy-purity-report' },
            h('div', { class: 'proxy-purity-section', text: sec.title }),
            ...rowsEl(sec.rows))));
      } catch (error) {
        body.replaceChildren(backBtn(), h('div', { class: 'note', text: `报告加载失败：${error?.message || error}` }));
      }
    }
    showSummary();
  } catch (error) { body.textContent = `检测失败：${error?.message || error}`; }
}
function openProxyActionMenu({ name, config, resolveConfig, canTest, onSpeedTest, onConnectivityTest, onPurityCheck }) {
  const body = h('div', { class: 'proxy-action-menu' });
  let close;
  close = openProxyActionSheet(name, body, h('div', { class: 'proxy-action-menu-actions' },
    h('button', { class: 'btn block', text: '关闭', onclick: () => close() })));
  const button = (label, action, disabled = false) => h('button', {
    type: 'button', class: 'proxy-action-menu-item', text: label, disabled,
    onclick: () => { close(); action?.(); },
  });
  body.append(
    button('网速测试', onSpeedTest || runProxySpeedTest, !canTest),
    button('配置信息', async () => {
      const submenu = h('div', { class: 'proxy-action-menu' }, note('正在读取节点配置…'));
      let childClose;
      childClose = openProxyActionSheet('配置信息', submenu, h('div', { class: 'proxy-action-menu-actions' },
        h('button', { class: 'btn block', text: '返回', onclick: () => childClose() })));
      let resolved = config;
      try { if (resolveConfig) resolved = await resolveConfig() || resolved; } catch (_) { /* keep available runtime data */ }
      if (!childClose.isCurrent()) return;
      const yaml = proxyConfigYaml(resolved);
      const uri = proxyConfigUri(resolved);
      const openReadonly = () => {
        const pre = h('pre', { class: 'logbox', text: resolved ? (yaml || JSON.stringify(resolved, null, 2)) : '当前选择的节点配置暂不可用', style: 'max-height:55vh;overflow:auto;white-space:pre-wrap;user-select:text' });
        let readonlyClose;
        const actions = h('div', { class: 'proxy-action-menu-actions' },
          h('button', { class: 'btn block', text: '关闭', onclick: () => readonlyClose() }),
          h('button', { class: 'btn block pri', text: '复制', onclick: async () => { await copyText(pre.textContent); uiToast('配置已复制'); } }));
        readonlyClose = openProxyActionSheet('配置查看（只读）', pre, actions);
      };
      submenu.replaceChildren(
        h('button', { class: 'proxy-action-menu-item', text: '生成二维码', disabled: !uri, onclick: () => {
          if (!uri) { uiToast('该节点类型暂不支持生成分享二维码'); return; }
          try {
            openChildSheet('节点二维码', h('div', { class: 'proxy-action-qr', html: qrSvg(uri, { size: 260 }) }),
              h('div', { class: 'proxy-action-menu-actions' }, h('button', { class: 'btn block', text: '关闭', onclick: () => closeSheet() })));
          } catch (_) { uiToast('URI 过长，无法生成二维码'); }
        } }),
        h('button', { class: 'proxy-action-menu-item', text: '节点分享(URI)', disabled: !uri, onclick: () => { childClose(); void shareProxyText(name, uri); } }),
        h('button', { class: 'proxy-action-menu-item', text: '配置查看(只读)', onclick: () => { childClose(); openReadonly(); } }),
        h('button', { class: 'proxy-action-menu-item', text: '配置分享(YAML)', disabled: !yaml, onclick: () => { childClose(); void shareProxyText(name, yaml); } }),
      );
    }),
    button('连通性测试', onConnectivityTest || runProxyConnectivityTest, !canTest),
    button('纯净度检测', onPurityCheck || runProxyPurityCheck, !canTest),
  );
}

function nodeCard(group, name, apiProxy, dict, pIndex, staticOnly = false) {
  const cfgMap = group.cfgMap || cfgProxyMap();
  const isGroup = !!(apiProxy && Array.isArray(apiProxy.all));
  const selected = group.now === name;
  const builtin = isBuiltinProxy(name, apiProxy);
  const direct = isDirectProxy(name, apiProxy);
  const compatible = isCompatibleProxy(name, apiProxy);
  const type = proxyType(name, apiProxy, cfgMap, pIndex);
  const showServerAddress = proxyPrefs.showNodeIP;
  const serverAddress = showServerAddress ? nodeServerAddress(name, apiProxy, cfgMap, dict, pIndex) : '';
  const initialDelay = delayValue(name, apiProxy);
  // DIRECT / COMPATIBLE 仍可测速并显示延迟；其它内置策略不显示无意义的延迟占位。
  const showDelay = !(builtin && !direct && !compatible);
  const delay = h('span', { class: 'proxy-node-delay' });
  setDelay(delay, showDelay ? initialDelay : null, { hidden: !showDelay, fail: nodeIsDead(name, apiProxy) });
  // 节点卡生成时就确定测速目标；代理组只追踪当前叶子节点，不批量测速整个组。
  const target = testTargetFor(name, apiProxy, dict, pIndex);
  const currentTarget = () => {
    const currentDict = liveData?.proxies || dict;
    return testTargetFor(name, nodeMeta(name, currentDict, providerIndexCache) || apiProxy, currentDict, providerIndexCache);
  };
  const testKey = group.name + '\u0000' + name;
  // 测速途中被重绘：新卡片要接着显示「测速中」，不能退回未测速
  if (showDelay && testing.has(testKey)) setDelay(delay, null, { loading: true });
  const canTest = isProxySpeedTestable(name, apiProxy) && !!target && !!group.live;
  const pillTitle = !showDelay ? ''
    : (!group.live ? '启动内核后才能测速'
      : (!target ? '暂无可测速节点'
        : (Number.isFinite(Number(initialDelay)) && Number(initialDelay) > 0
          ? `延迟 ${initialDelay} ms · 点击重新测速` : '未测速 · 点击测速')));
  // zashboard 里延迟胶囊本身就是测速入口，卡片上不再有独立的「测速」按钮
  const pill = h('button', {
    class: 'proxy-latency-tag' + (showDelay ? '' : ' is-hidden'),
    type: 'button', title: pillTitle,
    'aria-label': '测速此节点',
    disabled: !canTest || testing.has(testKey),
    onpointerdown: (ev) => {
      ev.stopPropagation();
      const node = ev.currentTarget.closest('.proxy-node');
      if (node) node.classList.add('speed-press');
    },
    onpointercancel: (ev) => {
      ev.stopPropagation();
      const node = ev.currentTarget.closest('.proxy-node');
      if (node) node.classList.remove('speed-press');
    },
    onclick: (ev) => {
      ev.stopPropagation();
      const node = ev.currentTarget.closest('.proxy-node');
      testOne(group, name, testKey, delay, ev.currentTarget, currentTarget());
      // 等本次点击的 active/focus 绘制完成后再恢复卡片状态，避免瞬间闪一下。
      setTimeout(() => { if (node) node.classList.remove('speed-press'); }, 80);
    },
  }, delay);
  const nodeEl = h('div', {
    class: `proxy-node${selected ? ' selected' : ''}${nodeIsDead(name, apiProxy) ? ' dead' : ''}`,
    dataset: { proxyNode: name },
    ...(staticOnly ? {} : { role: 'button', tabindex: '0' }), title: isGroup ? '点击将此代理组设为当前代理' : '点击切换此节点',
    // 与 zashboard 对齐：右键（桌面）/ 长按菜单（移动端）也能直接测速
    oncontextmenu: staticOnly ? undefined : (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (builtin) return; // 内置出站策略不打开长按动作菜单，也不冒泡到父策略组
      const currentDict = liveData?.proxies || dict;
      const target = isGroup ? selectedLeafForGroup(name, currentDict, providerIndexCache)
        : { name, meta: nodeMeta(name, currentDict, providerIndexCache) || apiProxy };
      const targetName = target.name || name;
      const targetConfig = nodeConfigFor(targetName, target.meta);
      openProxyActionMenu({ name: targetName, config: targetConfig,
        resolveConfig: async () => {
          await loadProviderServerAddresses();
          const latestDict = liveData?.proxies || currentDict;
          const latest = isGroup ? selectedLeafForGroup(name, latestDict, providerIndexCache) : target;
          return nodeConfigFor(latest.name || targetName, latest.meta) || targetConfig;
        },
        canTest: !!group.live, onSpeedTest: runProxySpeedTest,
        onConnectivityTest: runProxyConnectivityTest, onPurityCheck: runProxyPurityCheck });
    },
    // 代理组作为另一个代理组的成员时，同样可以通过父组的 PUT /proxies/{父组}
    // 进行选择；不能因为成员自身有 all 字段就屏蔽点击。
    onclick: staticOnly ? undefined : () => selectNode(group, name),
    onkeydown: staticOnly ? undefined : (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectNode(group, name); } },
  },
    h('div', { class: `proxy-node-name${showServerAddress ? ' has-server-address' : ''}`, title: name },
      h('span', { class: 'proxy-node-name-text', text: name }),
      showServerAddress ? h('span', {
        class: `proxy-node-server-address${serverAddress ? '' : ' is-loading'}`,
        title: serverAddress ? `服务器地址：${serverAddress}` : '',
      }, h('span', { class: 'proxy-node-server-address-text', text: serverAddress || '\u00a0' })) : null),
    h('div', { class: 'proxy-node-foot' },
      h('span', { class: 'proxy-node-type', title: nodeTypeText(apiProxy, type), text: nodeTypeText(apiProxy, type) }),
      pill));
  if (!staticOnly && proxySearchMode === 'nodes' && proxySearchValue) nodeEl.hidden = !matchesProxyNodeSearch(name);
  return nodeEl;
}

function paintSelections() {
  const page = document.getElementById('page-proxies');
  if (!page) return;
  page.querySelectorAll('.proxy-group-card').forEach(card => {
    const current = liveData?.proxies?.[card.dataset.proxyGroup];
    if (!current) return;
    // Update the same model used by pending lazy-card tasks; do not rebuild the grid.
    if (card._proxyGroup) { card._proxyGroup.now = current.now; card._proxyGroup.api = current; }
    // 「当前节点」文字在内部 span 里（跑马灯需要），只改 span 并重测滚动
    const nowClip = card.querySelector('.proxy-group-now');
    // 只改「当前」那一小段（.proxy-group-now-cur）：最终出站段
    // （.proxy-group-now-leaf）与它是同一个 clip 里的兄弟节点，下面
    // paintFinalOutbound 会接着重画叶子段，这里绝不能整体改 textContent。
    const nowText = nowClip && nowClip.querySelector('.proxy-group-now-cur');
    if (nowText) {
      const nowLabel = nowClip.querySelector('.proxy-group-now-label');
      if (nowLabel) nowLabel.textContent = '当前：';
      nowText.textContent = current.now || '未选择';
      // 前缀固定、整段滚动：按新内容重测可滚宽度
      refreshNowMarquee(nowClip.querySelector('.proxy-group-now-clip'));
    }
    // 选中变了，链尾叶子多半也跟着变：重画「→ 最终出站」
    paintFinalOutbound(card);
    syncGroupDelayChip(card);   // 选中节点变了，延迟 chip 跟着换
    card.querySelectorAll('.proxy-node').forEach(node => node.classList.toggle('selected', node.dataset.proxyNode === current.now));
  });
  // 出口组可能选中了代理组：其最终出站地址会随 now 链一起变化。
  // 只更新现有地址行，不重建节点卡片。
  if (proxyPrefs.showNodeIP) refreshNodeServerAddressDisplay(page);
  // 全局模式：这一步可能刚把 GLOBAL 的选中项换成了另一个组，
  // 链上的组卡要跟着增减（集合没变就什么都不做）。
  syncGlobalChainCards(page);
}

async function syncProxySnapshot(revision) {
  const snapshot = await fetchProxySnapshot();
  if (revision !== proxyMutationRev) return; // a later write owns the state
  if (!adoptProxyData(snapshot.proxies)) return;
  if (snapshot.providers?.providers) {
    providerData = snapshot.providers;
    providerIndexCache = providerProxyMap(providerData);
  }
  bumpDataRev();
  paintSelections();
  syncProxyAvailability();
}

async function selectNode(group, name) {
  if (!group.live) { uiToast('当前是配置预览，请先启动内核后再切换节点', 3000); return; }
  if (String(group.api?.type || group.type).toLowerCase().replace(/[- ]/g, '') === 'loadbalance' || group.type === '负载均衡') return;
  if (selectingGroups.has(group.name)) return;
  selectingGroups.add(group.name);
  let revision = ++proxyMutationRev;
  try {
    // Like upstream: re-check an already-selected node before deciding to skip PUT.
    if ((liveData?.proxies?.[group.name]?.now || group.now) === name) {
      await syncProxySnapshot(revision);
      if (liveData?.proxies?.[group.name]?.now === name) return;
    }
    await putProxy(group.name, name);
    // Success acknowledgement, not optimistic full-page repaint.
    if (group.api) group.api.now = name;
    group.now = name;
    if (liveData?.proxies?.[group.name]) liveData.proxies[group.name].now = name;
    // 主页出口信息只在代理节点真正切换后更新；普通切页不应重复触发外网检测。
    window.dispatchEvent(new CustomEvent('mihomo-proxy-node-changed', { detail: { group: group.name, node: name } }));
    revision = ++proxyMutationRev;
    bumpDataRev();
    paintSelections();
    // 「切换节点断开连接」：断开经该组的旧连接（chains 含组名的那些），
    // 让它们立刻经新节点重建；直连/其他组的连接不受影响。断开是切换的附加
    // 动作，失败只记日志——选中态已生效，不能误报成「切换失败」。
    let closed = 0;
    if (proxyPrefs.disconnectOnSwitch) {
      try { closed = await closeGroupConnections(group.name); }
      catch (e) { uiLog('warn', '切换后断开旧连接失败：', group.name, e && e.message); }
    }
    uiToast(closed ? `已切换到：${name}（已断开 ${closed} 条连接）` : '已切换到：' + name, 2400);
    syncProxySnapshot(revision).catch(e => {
      if (revision === proxyMutationRev) uiToast('节点已提交，回读失败：' + e.message, 3000);
    });
  } catch (e) {
    uiToast('切换失败：' + e.message, 3600);
  } finally { selectingGroups.delete(group.name); }
}

window.addEventListener('mihomo-mode-changed', () => {
  const page = document.getElementById('page-proxies');
  if (!page?._proxyMounted || !page.isConnected) return;
  // The toolbar's custom select is not rebuilt when only proxy data is rerendered.
  // Keep it in sync when mode changes elsewhere (e.g. the dashboard segmented control).
  const modeSelect = page.querySelector('.proxy-mode-select');
  if (modeSelect) modeSelect.value = proxyMode();
  renderProxyData(page);
});

window.addEventListener('mihomo-providers-updated', event => {
  const snapshot = event.detail;
  if (!snapshot?.proxies?.proxies) return;
  invalidateProviderServerAddresses();
  ++allLatencyGeneration;
  ++proxyMutationRev;
  // Provider refresh may legitimately remove nodes; use the authoritative full snapshot.
  liveData = snapshot.proxies;
  if (snapshot.providers?.providers) {
    providerData = snapshot.providers;
    providerIndexCache = providerProxyMap(providerData);
  }
  loadedOnce = true;
  bumpDataRev();
  const page = document.getElementById('page-proxies');
  if (page?._proxyMounted && page.isConnected) renderProxyData(page);
});

function testPaths(name, apiProxy) {
  const slash = String(name).indexOf('/');
  const inferredProvider = slash > 0 ? String(name).slice(0, slash) : '';
  const inferredNode = slash > 0 ? String(name).slice(slash + 1) : String(name);
  const providerName = (apiProxy && (apiProxy._providerName || apiProxy['provider-name'] || apiProxy.providerName)) || inferredProvider;
  const proxyName = (apiProxy && apiProxy.name) || (providerName ? inferredNode : name);
  const query = '?url=' + encodeURIComponent(TEST_URL) + '&timeout=' + TEST_TIMEOUT;
  // 候选路径按顺序试：mihomo 把 provider 节点合并进 /proxies，多数情况第一个就成；
  // 少数核心对这个名字只认 provider 接口，届时再退回 healthcheck（见 fetchOneDelay）。
  const paths = ['/proxies/' + encodeURIComponent(name) + '/delay' + query];
  if (providerName) {
    paths.push('/providers/proxies/' + encodeURIComponent(providerName) + '/' + encodeURIComponent(proxyName) + '/healthcheck' + query);
  }
  return paths;
}

// 单节点按钮对嵌套代理组沿着 now 解析到当前叶子节点；批量测速是否使用
// /group/{name}/delay 由 testGroupAll 按 zashboard 的代理组类型决定。
function testTargetFor(name, apiProxy, dict, pIndex) {
  // 与延迟表同一个「走到叶子」的实现：测谁和显示谁的延迟必须是同一个节点，
  // 否则会出现「显示的延迟是 A 的，测的却是 B」这种口径不一致。
  const targetName = nowLeafName(name, dict, pIndex);
  let targetMeta = nodeMeta(targetName, dict, pIndex);
  if (!isProxySpeedTestable(targetName, targetMeta)) return null;
  const paths = testPaths(targetName, Object.assign({}, pIndex?.get(targetName), targetMeta));
  return { path: paths[0], paths, name: targetName };
}

function yieldForPaint() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return new Promise(resolve => setTimeout(resolve, 0));
  }
  return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

// 页面切到后台时 requestAnimationFrame 不会触发，并发测速里一个卡住的 rAF
// 会白占一整条通道，所以后台一律退回 setTimeout。
function nextPaint() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return new Promise(resolve => setTimeout(resolve, 0));
  }
  return new Promise(resolve => requestAnimationFrame(resolve));
}

// ---------------------------------------------------------------
// 测速结论的判定口径（对齐 mihomo 内核实现，hub/route/proxies.go、groups.go）
//
//   GET /proxies/{name}/delay（以及 provider 的 .../healthcheck，共用同一处理器）
//     200 {"delay": N>0}                          → 可用
//     503 {"message":"An error occurred in the delay test"} → 测过但不通
//     504 {"message":"Timeout"}                   → 测速超时（内核同样记 delay=0 / alive=false）
//     404 {"message":"Resource not found"}        → 名字不认识：不是对节点的结论，换下一条路径
//   GET /group/{name}/delay
//     200 {成员名: 延迟}，**只收录测通的成员**；一个都没通 → 504
//
// 区分响应仅用于决定是否尝试另一条路径/组接口。候选都耗尽之后，
// 单测或批量补测仍失败，就像 Zashboard 的 one-by-one catch 一样写入 0；
// 显示失败、隐藏判断、计数必须使用同一结果，不能只改成叹号而保留旧正延迟。
// ---------------------------------------------------------------
// 桥通道（wget / 不带 -f 的 curl）拿不到状态码：这时按内核固定的错误文案兜底判定。
// 两个文案来自 mihomo 自己（newError("An error occurred in the delay test") /
// ErrRequestTimeout = "Timeout"），且只在响应体里出现，不会与传输层报错混淆。
const KERNEL_DEAD_MESSAGE = /^(an error occurred in the delay test|timeout)$/i;

// HTTP 状态码：直连通道放在 res.status，桥通道由 mihomo.sh 打在 stderr 上
function apiHttpStatus(res) {
  const direct = Number(res && res.status);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = String((res && res.stderr) || '').match(/MH_API_HTTP_STATUS=(\d{3})/);
  return m ? Number(m[1]) : 0;
}

// 一次延迟请求的结论：state = 'alive'（可用，带 delay）/ 'dead'（测过但不通）/ 'unknown'
function delayVerdict(res) {
  const parsed = parseJsonLoose(res && res.stdout);
  const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  const reason = String((body && (body.message || body.error)) || (res && res.stderr) || '').trim();
  if (body && 'delay' in body) {
    const n = Number(body.delay);
    if (Number.isFinite(n) && n > 0) return { state: 'alive', delay: n, reason: '' };
    return { state: 'dead', delay: 0, reason: reason || '延迟为 0' };
  }
  const status = apiHttpStatus(res);
  if (status === 503 || status === 504) return { state: 'dead', delay: 0, reason: reason || `内核 HTTP ${status}` };
  if (body && !status && !body.delay && KERNEL_DEAD_MESSAGE.test(reason)) return { state: 'dead', delay: 0, reason };
  return { state: 'unknown', delay: null, reason };
}

// 单节点测速专用请求：单次 HTTP 直取，多个节点天然并发。
//
// 逐个试候选路径，返回第一个「内核确实作答」的响应 —— 可用或不通都算作答，
// 只有空响应 / 404 / 400 这类「路径或名字不对」才换下一条路。
// 这样不会因为一个不通的节点就把等待时间翻倍，也才能拿到「确定不通」的结论。
async function fetchOneDelay(paths, budgetMs, request = apiGet) {
  const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
  let last = { stdout: '', stderr: '', hit: false };
  for (const path of list) {
    const r = await request(path, { timeout: Math.max(1, Math.ceil((budgetMs || 15000) / 1000)) });
    const res = { stdout: (r && r.stdout) || '', stderr: (r && r.stderr) || '', status: (r && r.status) || 0, hit: false };
    const v = delayVerdict(res);
    res.hit = v.state !== 'unknown';
    res.verdict = v;
    last = res;
    if (res.hit) return res;
  }
  return last;
}

// 单节点接口拿不到结果时的最后兜底：用一次组测速取这一个节点的延迟。
// 典型场景是 provider 节点走 /proxies/{name}/delay 被内核判为不存在，
// 而组测速接口能正常返回它 —— 没有这层兜底就是「能批量测、单个却永远失败」。
// 返回 {delay}（可用）/ {dead:true}（内核把它测成 0）/ null（没拿到结果）。
async function fetchDelayViaGroup(group, nodeName) {
  try {
    const path = groupDelayPath(group.name);
    let stdout = '';
    {
      const r = await withTimeout(apiGet(path, { timeout: Math.ceil((GROUP_DELAY_BUDGET + 2000) / 1000) }), TEST_TIMEOUT + 4000);
      stdout = (r && r.stdout) || '';
    }
    const j = parseJsonLoose(stdout);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    if (!Object.prototype.hasOwnProperty.call(j, nodeName)) return null;   // 没出现在表里：不冒充结论
    const n = Number(j[nodeName]);
    return Number.isFinite(n) && n > 0 ? { delay: n } : { dead: true };
  } catch (e) {
    return null;
  }
}

async function testOne(group, name, testKey, delayEl, button, target) {
  if (allLatencyTesting || !group.live || !target) return;
  if (testing.has(testKey)) return;
  testing.add(testKey);
  // 先独立更新胶囊反馈，再让出一帧给浏览器绘制；胶囊反馈不依赖测速返回。
  if (button) {
    button.disabled = true;
    button.classList.add('is-testing');
    button.setAttribute('aria-busy', 'true');
  }
  // 每次写回都现找一次胶囊：测速途中页面可能重绘，旧引用已经摘出文档
  const write = (n, opts) => {
    const el = delayEl?.isConnected ? delayEl : liveDelayEl(group.name, name);
    if (el) setDelay(el, n, opts);
  };
  write(null, { loading: true });
  let ok = null;      // 成功时是延迟数值
  let reason = '';
  let dead = false;   // 内核明确回答了「测过但不通」：可以记成不可用
  try {
    await yieldForPaint();
    // 预算 = 内核单节点超时 + 桥/轮询的富余
    const res = await fetchOneDelay(target.paths || [target.path], TEST_TIMEOUT + 4000);
    const v = res.verdict || delayVerdict(res);
    if (v.state === 'alive') ok = v.delay;
    else if (v.state === 'dead') { dead = true; reason = v.reason; }
    else reason = v.reason || '没有返回有效延迟';
  } catch (e) {
    reason = (e && e.message) ? String(e.message) : '测速请求失败';
  }
  // 内核没作答（桥超时 / 路径不对，不是「不通」）时，改用组测速接口再试一次
  let usedGroupTest = false;
  if (ok == null && !dead) {
    const g = await fetchDelayViaGroup(group, name);
    usedGroupTest = true;
    if (g && g.delay) { ok = g.delay; reason = ''; }
    else if (g && g.dead) { dead = true; reason = reason || '内核组测速未通过'; }
  }
  try {
    if (ok != null) {
      recordNodeLatency(name, ok);
      write(ok);
    } else {
      // Like Zashboard's one-by-one test catch: a failed completed test is 0.
      // Do not paint `!` while keeping an older positive availability sample.
      recordNodeLatency(name, 0);
      write(0, { fail: true });
      // 失败原因：胶囊悬浮可见，同时弹一次提示——单节点测速是明确的手动操作，
      // 静默失败只会让人以为是界面坏了。
      const msg = String(reason || '').trim().slice(0, 140);
      const pill = button?.isConnected ? button : livePillEl(group.name, name);
      if (pill) pill.title = msg ? `测速失败：${msg}` : '测速失败';
      try { uiToast(`测速失败：${name}${msg ? ' — ' + msg : ''}`, 3600); } catch (e) { /* 提示失败不影响结果写回 */ }
    }
  } finally {
    testing.delete(testKey);
    // 胶囊可能已被重绘换掉：旧的那个已经不在文档里，恢复也要落到当前这个
    const pill = button?.isConnected ? button : livePillEl(group.name, name);
    if (pill) {
      pill.disabled = false;
      pill.classList.remove('is-testing');
      pill.removeAttribute('aria-busy');
    }
    // 可用性有结论就立刻对齐卡片：勾着「隐藏不可用节点」时测不通的节点马上消失，
    // 组兜底里顺带复测恢复的其它节点也会自己出现。
    syncProxyAvailability();
    // 走组测速接口、或所在组会自动改选时，回读一次刷新「当前选中」标记
    if (usedGroupTest || groupAutoSelects(group)) await refreshSelectionAfterTest();
  }
}

// ---------- 组头延迟胶囊点击测速 ----------
// zashboard 同款：组头的延迟胶囊本身就是测速入口，测的是该组当前选中链条
// 末端的叶子节点——不管这个组是展开还是收起都能点（双排紧凑卡、单列组头、
// 浮层整宽卡三处胶囊共用这一个函数，写回时直接找这张卡自己的胶囊，不走
// liveDelayEl／livePillEl 那套「按组名+成员名找节点卡片」的查找，避免叶子
// 恰好是组内直属成员、组又展开着时，结果被错写进节点列表里的那一行。
async function testGroupHeadDelay(group, dict, pIndex, card) {
  if (!card || allLatencyTesting || !group.live) return;
  const headKey = groupHeadTestKey(group.name);
  if (testing.has(headKey)) return;
  const liveDict = liveData?.proxies || dict;
  const target = testTargetFor(group.name, liveDict[group.name], liveDict, pIndex);
  if (!target) return;
  const leaf = target.name;
  // 每次写回都现找一次这张卡自己的胶囊：测速途中卡片可能被重绘换掉。
  const liveChips = () => [...card.querySelectorAll(':scope > .proxy-group-head .proxy-group-delaytag')];
  const write = (n, opts) => {
    liveChips().forEach(tag => {
      const inner = tag.querySelector('.proxy-node-delay');
      if (inner) setDelay(inner, n, opts);
    });
  };
  const setBusy = (busy) => {
    liveChips().forEach(tag => {
      tag.disabled = busy;
      tag.classList.toggle('is-testing', busy);
      if (busy) tag.setAttribute('aria-busy', 'true'); else tag.removeAttribute('aria-busy');
    });
  };
  testing.add(headKey);
  setBusy(true);
  write(null, { loading: true });
  let ok = null;
  let reason = '';
  let dead = false;
  let usedGroupTest = false;
  try {
    await yieldForPaint();
    const res = await fetchOneDelay(target.paths || [target.path], TEST_TIMEOUT + 4000);
    const v = res.verdict || delayVerdict(res);
    if (v.state === 'alive') ok = v.delay;
    else if (v.state === 'dead') { dead = true; reason = v.reason; }
    else reason = v.reason || '没有返回有效延迟';
  } catch (e) {
    reason = (e && e.message) ? String(e.message) : '测速请求失败';
  }
  if (ok == null && !dead) {
    const g = await fetchDelayViaGroup(group, leaf);
    usedGroupTest = true;
    if (g && g.delay) { ok = g.delay; reason = ''; }
    else if (g && g.dead) { dead = true; reason = reason || '内核组测速未通过'; }
  }
  try {
    if (ok != null) {
      recordNodeLatency(leaf, ok);
      write(ok);
    } else {
      recordNodeLatency(leaf, 0);
      write(0, { fail: true });
      const msg = String(reason || '').trim().slice(0, 140);
      try { uiToast(`测速失败：${leaf}${msg ? ' — ' + msg : ''}`, 3600); } catch (e) { /* 提示失败不影响结果写回 */ }
    }
  } finally {
    testing.delete(headKey);
    setBusy(false);
    syncProxyAvailability();
    if (usedGroupTest || groupAutoSelects(group)) await refreshSelectionAfterTest();
    syncGroupDelayChip(card);   // 落定一次，保证最终显隐/数值与全局口径一致
  }
}

function speedTestGroupType(group) {
  const raw = (group && group.api && group.api.type) || (group && group.cfg && group.cfg.type) || '';
  return String(raw || '').trim().toLowerCase().replace(/_/g, '-');
}

function groupDelayPath(name) {
  return '/group/' + encodeURIComponent(name) + '/delay?url=' +
    encodeURIComponent(TEST_URL) + '&timeout=' + BATCH_TIMEOUT;
}

// 给 promise 套总预算：内核不支持组接口或进程卡住时不能一直挂着，
// 超时就放弃这次结果，交给下面的并发补测兜底。
function withTimeout(promise, ms) {
  if (!ms || ms <= 0) return promise;
  let timer = 0;
  const guard = new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, guard]).finally(() => { clearTimeout(timer); });
}

// 一次请求让内核测完整组，返回 { 成员名: 延迟 }（0 表示测了但不通）；
// 拿不到可信结果时返回 null。这是最快的路径：前端只有一个请求在飞，
// 并发完全发生在内核内部，UI 和桥都没有压力。
async function fetchGroupDelays(groupName, names, request = apiGet) {
  try {
    // 单次请求直取：并发完全发生在内核内部，UI 和桥都没有压力。
    let j = null;
    {
      const r = await withTimeout(
        request(groupDelayPath(groupName), { timeout: Math.ceil((GROUP_DELAY_BUDGET + 2000) / 1000) }),
        GROUP_DELAY_BUDGET);
      j = r ? parseJsonLoose(r && r.stdout) : null;
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const out = new Map();
    names.forEach(name => {
      // 内核对这个成员的写法不一致（数值 / 0 / null），只认自己能识别的成员名；
      // 没出现的名字留给后面的补测，不在这里冒充结果。
      if (!Object.prototype.hasOwnProperty.call(j, name)) return;
      const n = Number(j[name]);
      out.set(name, Number.isFinite(n) && n > 0 ? n : 0);
    });
    // 一个成员都没回应才算组接口不可用（返回空对象 / 错误体），整批作废走补测。
    // 回应了但值是 0 不代表接口坏了——那更可能是节点真的不通，直接显示失败；
    // 否则几十个不通的节点会白白再跑一轮，前台按钮跟着变卡。
    return out.size ? out : null;
  } catch (e) {
    return null;
  }
}

function setBatchButtonBusy(button, busy) {
  if (!button) return;
  if (busy) {
    // 真正禁用原生按钮，避免测速中的第二次 pointer/click 事件进入桥；
    // 外观由 is-testing 自己控制，不使用默认灰色样式。
    button.innerHTML = ALL_LATENCY_SPINNER;
    button.disabled = true;
    button.dataset.batchBusy = 'true';
    button.classList.add('is-testing');
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-disabled', 'true');
  } else {
    button.innerHTML = ALL_LATENCY_ICON;
    button.disabled = false;
    delete button.dataset.batchBusy;
    button.classList.remove('is-testing');
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-disabled');
  }
}

function syncBatchButtons(groupName, busy) {
  const page = document.getElementById('page-proxies');
  if (!page) return;
  page.querySelectorAll('.proxy-group-card').forEach(cardEl => {
    if (cardEl.dataset.proxyGroup !== groupName) return;
    setBatchButtonBusy(cardEl.querySelector('.proxy-batch-btn'), busy);
  });
}

// Collect all real leaf nodes independently of current mode, visibility and lazy DOM.
function allLatencyJobs() {
  const dict = liveData?.proxies || {};
  const jobs = new Map();
  for (const name of new Set([...Object.keys(dict), ...providerIndexCache.keys()])) {
    const meta = nodeMeta(name, dict, providerIndexCache);
    if (retainedByZashboard(meta) || !isLatencyTestable(name, meta)) continue;
    const identity = latencyIdentity(name, meta);
    if (!jobs.has(identity)) jobs.set(identity, { name });
  }
  return [...jobs.values()];
}
function syncAllLatencyButtons() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('.proxy-test-all-btn').forEach(button => {
    button.disabled = allLatencyTesting || !Number(state.status?.running) || !liveData?.proxies;
    button.setAttribute('aria-busy', String(allLatencyTesting));
    button.title = allLatencyTesting ? `测速所有节点（${allLatencyDone}/${allLatencyTotal}）` : '测速所有节点';
    const busy = String(allLatencyTesting);
    if (button.dataset.testing !== busy) {
      button.dataset.testing = busy;
      button.innerHTML = allLatencyTesting ? ALL_LATENCY_SPINNER : ALL_LATENCY_ICON;
    }
  });
}
// All/group buttons share testGroupAll: kernel group delay first, then the
// SAME eight-lane fallback. This request gate is shared across all active groups
// so three group tasks cannot silently multiply fallback concurrency to 24.
function createBatchRequestGate(current) {
  let active = 0;
  const queue = [], cache = new Map();
  const drain = () => {
    while (active < BATCH_CONCURRENCY && queue.length) {
      const { path, opts, resolve, reject } = queue.shift();
      if (!current()) { resolve(null); continue; }
      ++active;
      Promise.resolve().then(() => apiGet(path, opts)).then(resolve, reject)
        .finally(() => { --active; drain(); });
    }
  };
  return (path, opts) => {
    if (!current()) return Promise.resolve(null);
    if (!cache.has(path)) cache.set(path, new Promise((resolve, reject) => {
      queue.push({ path, opts, resolve, reject }); drain();
    }));
    return cache.get(path);
  };
}
async function testAllNodes() {
  if (allLatencyTesting || !Number(state.status?.running) || !liveData?.proxies) return;
  if (testing.size || batchTestingGroups.size) {
    uiToast('已有节点测速进行中，请稍后再试', 2400); return;
  }
  const jobs = allLatencyJobs();
  if (!jobs.length) { uiToast('暂无可测速节点', 2400); return; }
  const generation = allLatencyGeneration, pid = currentKernelPid();
  const current = () => generation === allLatencyGeneration && pid === currentKernelPid()
    && !!Number(state.status?.running) && !!liveData?.proxies;
  const dict = liveData.proxies, pIndex = providerIndexCache;
  // Assign each real leaf to one owning group; group endpoints may internally
  // cover overlapping membership, but frontend results/fallbacks are deduplicated.
  const remaining = new Map(jobs.map(job => [latencyIdentity(job.name, nodeMeta(job.name, dict, pIndex)), job]));
  const groups = [];
  for (const [name, api] of Object.entries(dict)) {
    if (!Array.isArray(api?.all)) continue;
    const all = api.all.filter(member => {
      const meta = nodeMeta(member, dict, pIndex);
      if (retainedByZashboard(meta)) return false;
      return remaining.delete(latencyIdentity(member, meta));
    });
    if (all.length) groups.push({ name, all, api, live: true });
  }
  if (remaining.size) groups.push({ name: '\u0000all-unassigned',
    all: [...remaining.values()].map(job => job.name), api: { type: 'Selector' }, live: true, skipGroupDelay: true });
  allLatencyTesting = true; allLatencyDone = 0; allLatencyTotal = jobs.length;
  syncAllLatencyButtons();
  const results = new Map();
  const session = {
    current, request: createBatchRequestGate(current),
    onResult(name, delay) {
      results.set(latencyIdentity(name, nodeMeta(name, dict, pIndex)), delay);
      allLatencyDone = results.size; syncAllLatencyButtons();
    },
  };
  let cursor = 0;
  try {
    uiToast(`正在测速所有节点（共 ${jobs.length} 个）`, 1800);
    const lane = async () => {
      while (current()) {
        const group = groups[cursor++]; if (!group) return;
        await testGroupAll(group, dict, pIndex, null, { session, skipGroupDelay: !!group.skipGroupDelay });
      }
    };
    await Promise.all(Array.from({ length: Math.min(ALL_GROUP_CONCURRENCY, groups.length) }, lane));
    if (current()) {
      await refreshSelectionAfterTest();
      const success = [...results.values()].filter(value => value > 0).length;
      if (current()) uiToast(`所有节点测速完成：成功 ${success}，失败 ${results.size - success}，共 ${jobs.length} 个`, 3600);
    }
  } catch (e) {
    uiToast('所有节点测速失败：' + (e?.message || String(e)), 3600);
  } finally {
    allLatencyTesting = false;
    syncAllLatencyButtons(); syncProxyAvailability();
  }
}

async function testGroupAll(group, dict, pIndex, batchBtn, options = {}) {
  // 测速中用原生 disabled 阻断第二次事件，避免正在跑的这一批请求被再触发一次；
  // 锁放在代理组状态而不是按钮 DOM 上，页面重绘后也不能绕过。
  if ((allLatencyTesting && !options.session) || !group.live || batchTestingGroups.has(group.name)) return;
  const generation = allLatencyGeneration, pid = currentKernelPid();
  const current = options.session?.current || (() => generation === allLatencyGeneration
    && pid === currentKernelPid() && !!Number(state.status?.running) && !!liveData?.proxies);
  if (!current()) return;
  const request = options.session?.request || apiGet;
  const batchResults = new Map();
  const record = (name, value) => {
    if (!current()) return;
    batchResults.set(name, value);
    recordNodeLatency(name, value); options.session?.onResult(name, value);
  };
  batchTestingGroups.add(group.name);
  syncBatchButtons(group.name, true);
  setBatchButtonBusy(batchBtn, true);
  // 先让浏览器真正绘制闪电按钮的点击反馈，再做节点收集和测速准备。
  await yieldForPaint();
  if (!current()) {
    batchTestingGroups.delete(group.name); syncBatchButtons(group.name, false);
    setBatchButtonBusy(batchBtn, false); return;
  }
  const page = document.getElementById('page-proxies');
  const groupEl = options.card?.isConnected ? options.card : page && [...page.querySelectorAll('.proxy-group-card')]
    .find(el => el.dataset.proxyGroup === group.name);
  const delayEls = new Map();
  if (groupEl) {
    // 收起的组还没有卡片 DOM，这里补建（分批，不阻塞）。
    // 来不及建的卡片拿不到 delayEl，结果仍会进入统一延迟样本，之后展开/重绘时自然显示。
    if (groupEl._mountNodes) groupEl._mountNodes(false);
    groupEl.querySelectorAll('.proxy-node').forEach(node => {
      const name = node.dataset.proxyNode;
      if (name) delayEls.set(name, node.querySelector('.proxy-node-delay'));
    });
  }

  // 与外部面板一样先过滤不可测速项目，但「隐藏不可用节点」筛掉的节点照样要测：
  // 它们当初就是因为不通才被藏起来的，不测就永远不知道它已经恢复，
  // 于是「测速当前代理组后可用节点一直不回来」。它们没有卡片，
  // 结果只更新健康状态与缓存，收尾时再由 syncGroupCardNodes 决定要不要显示。
  const items = [];
  group.all.forEach(name => {
    const meta = nodeMeta(name, dict, pIndex);
    if (!isProxySpeedTestable(name, meta)) return;
    const key = group.name + '\u0000' + name;
    if (testing.has(key)) return;
    // 与卡片显示保持同一套 Zashboard 保留规则
    const hidden = !keepWhenHidingDead(name, meta);
    items.push({ name, key, meta, hidden, delayEl: hidden ? null : (delayEls.get(name) || null), done: false });
  });
  if (!items.length) {
    batchTestingGroups.delete(group.name);
    syncBatchButtons(group.name, false);
    setBatchButtonBusy(batchBtn, false);
    if (!options.session && current()) uiToast(`代理组「${group.name}」暂无可测速节点`, 2400);
    return;
  }

  // 批量结果合帧写入，避免节点数量大时每个响应都触发一次布局和绘制。
  const paintQueue = new Map();
  let paintRaf = 0;
  // 以 item 为键（同一节点多次写入只保留最后一次），写回时现找胶囊：
  // 批量测速期间页面重绘会把旧引用摘出文档，直接写会写进孤儿节点。
  const paint = (item, n, opts) => {
    // 被筛选隐藏的节点没有卡片：结果已经进入统一延迟样本，
    // 收尾时该出现的节点会带着这次的延迟一起建出来。
    if (item.hidden || !current()) return;
    paintQueue.set(item, { n, opts });
    if (!paintRaf) {
      paintRaf = requestAnimationFrame(() => {
        if (!current()) { paintQueue.clear(); paintRaf = 0; return; }
        paintQueue.forEach((v, item) => {
          const el = item.delayEl?.isConnected ? item.delayEl : liveDelayEl(group.name, item.name);
          if (el) setDelay(el, v.n, v.opts);
        });
        paintQueue.clear();
        paintRaf = 0;
      });
    }
  };

  // 组接口常常不到一秒就返回，立刻刷状态反而闪一下；慢到阈值才给测速中反馈。
  const hintTimer = setTimeout(() => {
    items.forEach(item => {
      if (item.done || !current()) return;
      const el = item.delayEl?.isConnected ? item.delayEl : liveDelayEl(group.name, item.name);
      if (el) setDelay(el, null, { loading: true });
    });
  }, PENDING_HINT_MS);

  try {
    // 第一优先：mihomo 的组测速接口。一次请求测完整组，并发发生在内核内部，
    // 前端只有一个请求在飞，所以既最快也完全不影响展开和滚动。
    const groupDelays = options.skipGroupDelay ? null : await fetchGroupDelays(group.name, items.map(item => item.name), request);
    if (!current()) return;
    if (groupDelays) {
      items.forEach(item => {
        if (!groupDelays.has(item.name)) return;
        const n = groupDelays.get(item.name);
        item.done = true;
        record(item.name, n);
        // 0 是内核明确测过但不通，直接显示失败；不再丢进补测空耗一轮。
        if (n > 0) { paint(item, n); }
        else paint(item, 0, { fail: true });
      });
    }
    // 剩下的多是嵌套组（组接口只测第一层，不递归到叶子）和组接口没返回的成员，
    // 交给并发池补测；绝大多数普通组走到这里时已经全部完成。
    const pending = items.filter(item => !item.done);
    if (!pending.length) return;

    // 同一个测试路径的多个节点合并成一个请求，结果一次性写回所有卡片。
    const byPath = new Map();
    pending.forEach(item => {
      const target = testTargetFor(item.name, item.meta, dict, pIndex);
      if (!target) return;
      const path = batchPath(target.path);
      let job = byPath.get(path);
      if (!job) { job = { target: { path, paths: target.paths.map(batchPath) }, items: [] }; byPath.set(path, job); }
      job.items.push(item);
    });
    const jobs = [...byPath.values()];
    jobs.forEach(job => job.items.forEach(item => testing.add(item.key)));
    // 每路补测的结论：{delay} 可用 / {dead:true} 内核测过但不通 / null 没拿到结论
    const settleJob = (job, verdict) => {
      if (!current()) return;
      if (verdict && verdict.dead) {
        // 内核明确判不通 → 记成不可用：勾着「隐藏不可用节点」时卡片立刻消失
        job.items.forEach(item => { record(item.name, 0); paint(item, 0, { fail: true }); });
      } else if (verdict && Number.isFinite(verdict.delay) && verdict.delay > 0) {
        job.items.forEach(item => {
          record(item.name, verdict.delay);
          paint(item, verdict.delay);
        });
      } else {
        // An exhausted/throwing fallback is a failed completed sample too.
        job.items.forEach(item => { record(item.name, 0); paint(item, 0, { fail: true }); });
      }
      job.items.forEach(item => testing.delete(item.key));
    };

    // 后台通道不可用时的统一兜底：浏览器侧滑窗并发，并发度不变。
    const runLanePool = async (list) => {
      if (!list.length) return;
      const lanes = Math.max(1, Math.min(BATCH_CONCURRENCY, list.length));
      let cursor = 0;
      const runLane = async () => {
        while (current()) {
          const index = cursor++;
          if (index >= list.length) return;
          const job = list[index];
          await waitForBatchIdle();
          if (!current()) return;
          let verdict = null;
          try {
            // 走与单节点测速同一套判定：组接口漏掉的成员多是测不通的，
            // 这里必须把 503/504 认成「确定不通」，否则它们永远不会被隐藏。
            const res = await fetchOneDelay(job.target.paths, BATCH_TIMEOUT + 4000, request);
            const v = res.verdict || delayVerdict(res);
            verdict = v.state === 'dead' ? { dead: true }
              : v.state === 'alive' ? { delay: v.delay } : null;
          } catch (e) {
            verdict = null;
          }
          settleJob(job, verdict);
          await nextPaint();
        }
      };
      await Promise.all(Array.from({ length: lanes }, runLane));
    };

    // 并发池：每路都是一次独立的 HTTP 请求，天然并发，无需点火 + 轮询。
    await runLanePool(jobs);

  } finally {
    clearTimeout(hintTimer);
    // 无论请求失败、页面离开还是桥命令异常，都恢复整个代理组的批量按钮。
    items.forEach(item => testing.delete(item.key));
    if (paintRaf) await new Promise(resolve => requestAnimationFrame(resolve));
    // 这一批里可用性变过的节点，按当前筛选就地增删卡片：
    // 恢复可用的立刻出现（不等下次刷新），测不通的收起。
    syncProxyAvailability();
    batchTestingGroups.delete(group.name);
    syncBatchButtons(group.name, false);
    setBatchButtonBusy(batchBtn, false);
    // 自动选择类组（URLTest / Fallback）测完会换节点：回读一次刷新选中态
    if (current() && !options.session && groupAutoSelects(group)) await refreshSelectionAfterTest();
    // Global batches already have one aggregate toast. Only a fully completed,
    // still-current manual group batch reports a per-group result here.
    if (!options.session && current() && batchResults.size === new Set(items.map(item => item.name)).size) {
      const success = [...batchResults.values()].filter(value => value > 0).length;
      uiToast(`代理组「${group.name}」测速完成：成功 ${success}，失败 ${batchResults.size - success}，共 ${batchResults.size} 个`, 3600);
    }
  }
}

// 接口失败时把「到底是没返回、还是返回了但解析不了」讲清楚。
// 以前一律是「内核未返回代理列表」，看不出区别，只能靠猜；而这两类
// 失败的原因完全不同（一个在通道/内核侧，一个在数据格式侧）。
function describeApiFailure(path, r, j) {
  const raw = String((r && r.stdout) || '');
  const err = String((r && r.stderr) || '').trim();
  const status = apiHttpStatus(r);
  const parts = [
    `请求 ${path}`,
    `errno=${r && r.errno !== undefined ? r.errno : '?'}`,
    status ? `HTTP ${status}` : '',
    `返回 ${raw.length} 字节`,
    j ? '解析成功但缺少 proxies 字段' : '解析失败',
  ].filter(Boolean);
  if (err) parts.push(`stderr=${err.slice(0, 200)}`);
  // 只截取开头：足够判断是 JSON、HTML 错误页还是空响应
  if (raw) parts.push(`开头=${raw.slice(0, 160).replace(/\s+/g, ' ')}`);
  return parts.join(' | ');
}

// 节点元数据匹配诊断。订阅节点的协议类型全变「未知」时，原因通常是
// 「组里的名字」和「接口返回的键」写法对不上；这里把两边样例都列出来，
// 一眼就能看出差在哪（有没有 provider 前缀、有没有多余空格/emoji 等）。
function collectMetaDiag() {
  const dict = liveData && liveData.proxies && typeof liveData.proxies === 'object' ? liveData.proxies : {};
  const pIndex = providerIndexCache;
  const groups = liveGroups(liveData);
  const all = new Set(groups.flatMap(g => g.all));
  const missing = [];
  all.forEach(n => { if (!nodeMeta(n, dict, pIndex)) missing.push(n); });
  const lines = [];
  lines.push(`代理组 ${groups.length} · 节点 ${all.size} · 未匹配 ${missing.length}`);
  lines.push('');
  lines.push(`/proxies 键数量: ${Object.keys(dict).length}`);
  lines.push(`provider: ok=${providerDiag.ok} 订阅数=${providerDiag.count} 索引节点=${providerDiag.indexed || 0} 响应字节=${providerDiag.bytes || 0}`);
  if (providerDiag.error) lines.push(`provider 错误: ${providerDiag.error}`);
  lines.push('');
  if (missing.length) {
    lines.push(`未匹配节点（前 8 个）:`);
    missing.slice(0, 8).forEach(n => lines.push(`  [${n}]`));
    lines.push('  JSON: ' + JSON.stringify(missing.slice(0, 8)));
  }
  const keys = Object.keys(dict);
  if (keys.length) {
    lines.push('');
    lines.push(`/proxies 键样例（前 8 个）:`);
    keys.slice(0, 8).forEach(k => lines.push(`  [${k}]`));
    lines.push('  JSON: ' + JSON.stringify(keys.slice(0, 8)));
  }
  if (pIndex && pIndex.size) {
    const pk = [...pIndex.keys()];
    lines.push('');
    lines.push(`provider 索引键样例（前 8 个，共 ${pk.length}）:`);
    pk.slice(0, 8).forEach(k => lines.push(`  [${k}]`));
    lines.push('  JSON: ' + JSON.stringify(pk.slice(0, 8)));
  }
  return lines.join('\n');
}

function showMetaDiag() {
  const text = collectMetaDiag();
  const pre = h('pre', {
    class: 'logbox', style: 'max-height:52vh;white-space:pre-wrap;word-break:break-all;font-size:11.5px',
    text,
  });
  const copyBtn = h('button', { class: 'btn block pri', text: '复制诊断结果', style: 'margin-top:10px' });
  copyBtn.onclick = async () => {
    try { await copyText(text); uiToast('诊断结果已复制'); closeSheet(); }
    catch (e) { uiToast('复制失败，请长按选择文本'); }
  };
  openSheet('节点匹配诊断', pre, copyBtn);
}

// 启动宽限：内核进程拉起到 external-controller 开始监听有一小段空窗（实机几百毫秒～数秒）。
// 这段时间 /proxies 连不上是「还没好」而不是「坏了」——不应弹红字，静默等它就绪。
// 触发来源：① 总开关刚按下启动；② 重启服务按下瞬间（app.js cue）；③ 内核配置刚生效
// （invalidateProxyData：保存后重启 / 热重载 / 服务重启）；④ 状态显示内核刚起不久（uptime_sec 很小）。
let coreStartingUntil = 0;
// 只延长不缩短：多个入口（总开关 30s、重启 cue、配置生效 20s）可能先后调用，
// 后到的短窗口不能把先到的长窗口截短。
export function markCoreStarting(ms = 30000) {
  const until = Date.now() + ms;
  if (until > coreStartingUntil) coreStartingUntil = until;
}
function inStartGrace() {
  if (Date.now() < coreStartingUntil) return true;
  const st = state.status;
  const up = st ? Number(st.uptime_sec) : NaN;
  return !!(st && Number(st.running) && Number.isFinite(up) && up >= 0 && up < 20);
}
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 总开关已关：内核没在跑，/proxies 必然连不上。此时任何网络尝试（连接失败 → 重试 →
// provider 降级逐个取）都只是空等，白白让用户盯几秒骨架。
function coreIsStopped() {
  return !!(state.status && !Number(state.status.running));
}

async function loadProxyData(el, force = false, soft = false) {
  if (!el) return;
  if (coreIsStopped()) {   // 停止态：不发任何请求，直接出「内核未运行」
    liveData = null;
    loadedOnce = true;
    if (el.isConnected) renderProxyData(el);
    return;
  }
  if (loading) return;
  if (!force && liveData) { renderProxyData(el); return; }
  loading = true;
  const loadId = ++proxyLoadGeneration;
  // 软刷新且已有旧数据：中途不重绘（/proxies 先回、provider 后回会各画一次），
  // 等两路齐了只换一次，避免「先变一次、再变一次」的多次闪动。
  const quietFirst = soft && !!liveData;
  const revision = proxyMutationRev;
  liveError = '';
  // 先显示 /proxies 的组列表，provider 元数据在后台补齐；不让第二个请求阻塞首屏。
  const proxyPromise = apiGet('/proxies', { big: true });
  // trim：服务端只保留每个节点最近 3 条延迟 history。上百个订阅节点时这个
  // 响应能到几 MB，过 CGI 桥会被压垮（拿到空响应 → 节点类型全未知）。
  // 留 3 条是为了保住延迟显示：显示与过滤均取最后一条 history，不向前寻找旧的成功值。
  const providerPromise = apiGet('/providers/proxies', { big: true, trim: true })
    .catch(e => ({ errno: -1, stdout: '', stderr: String(e) }));
  try {
    let r = await proxyPromise;
    if (loadId !== proxyLoadGeneration) return;
    let j = parseJsonLoose(r && r.stdout);
    if ((!j || !j.proxies) && !liveData && inStartGrace() && !coreIsStopped()) {
      // 内核刚启动、控制器还没监听：骨架原样保留，每 0.7 秒静默重试，最多约 9 秒。
      // 静默等待期间给出解释；软刷新不写（旧内容原样保留，不闪状态行）
      if (!soft) setProxySummary(el, '内核启动中，等待代理列表…');
      for (let i = 0; i < 13 && (!j || !j.proxies); i++) {
        await sleep(700);
        if (revision !== proxyMutationRev || coreIsStopped()) break;
        r = await apiGet('/proxies', { big: true });
        if (loadId !== proxyLoadGeneration) return;
        j = parseJsonLoose(r && r.stdout);
      }
    }
    if ((!j || !j.proxies) && !coreIsStopped()) {
      // 大响应偶发一次拿不全（CGI 往返 + base64），重试一次再判失败。
      // 不重试的话整页会退回配置预览，节点协议类型全变「未知」。
      r = await apiGet('/proxies', { big: true });
      if (loadId !== proxyLoadGeneration) return;
      j = parseJsonLoose(r && r.stdout);
    }
    if (!j || !j.proxies) {
      // 已有可用数据时不因为一次失败就把整页清空：代价太大，
      // 而且这次失败很可能只是偶发的超时/截断。
      if (!liveData) throw new Error(describeApiFailure('/proxies', r, j));
      liveError = describeApiFailure('/proxies', r, j);
    } else if (revision === proxyMutationRev) {
      if (!adoptProxyData(j)) {
        liveError = '新数据不完整，已保留上一次的代理列表';
      } else {
        // Only clear the dirty marker after the post-restart proxy snapshot was accepted.
        el._proxyNeedsRefresh = false;
      }
    }
    bumpDataRev();
    if (!quietFirst && revision === proxyMutationRev && el.isConnected) renderProxyData(el);
  } catch (e) {
    if (loadId !== proxyLoadGeneration) return;
    liveError = e && e.message ? e.message : String(e);
    // 同上：只有确实没有数据时才置空，否则保留旧列表继续用
    if (!liveData) {
      providerData = null;
      providerIndexCache = new Map();
      bumpDataRev();
    }
  }
  if (coreIsStopped()) {   // 加载途中被关：跳过 provider 阶段（重试 + 逐个降级最慢）
    loading = false;
    loadedOnce = true;
    liveData = null;
    if (el.isConnected) renderProxyData(el);
    return;
  }
  try {
    let pr = await providerPromise;
    if (loadId !== proxyLoadGeneration) return;
    let pj = parseJsonLoose(pr && pr.stdout);
    if (pj && pj.providers) {
      providerDiag = { ok: true, count: Object.keys(pj.providers).length, bytes: (pr.stdout || '').length, error: '' };
    } else {
      // 订阅节点只存在于这个接口里：/proxies 通常不含它们，provider 一失败
      // 整片节点就只剩名字、类型全变「未知」。所以这里也要重试一次。
      pr = await apiGet('/providers/proxies', { big: true, trim: true });
      if (loadId !== proxyLoadGeneration) return;
      pj = parseJsonLoose(pr && pr.stdout);
      if (pj && pj.providers) {
        providerDiag = { ok: true, count: Object.keys(pj.providers).length, bytes: (pr.stdout || '').length, error: '' };
      } else {
        // 全量接口仍然拿不到（内核不支持 / 响应依旧过大）：退一步按订阅逐个取。
        // 单次只拉一个订阅，响应体积小一个量级，成功率远高于全量。
        const part = await loadProvidersOneByOne();
        if (loadId !== proxyLoadGeneration) return;
        if (part) {
          pj = part;
          providerDiag = { ok: true, count: Object.keys(pj.providers).length, bytes: part._bytes || 0, error: '（已降级：按订阅逐个获取）' };
        } else {
          providerDiag = {
            ok: false, count: 0, bytes: (pr.stdout || '').length,
            error: describeApiFailure('/providers/proxies', pr, pj) + (part === null ? ' | 逐个降级也未取到' : ''),
          };
        }
      }
    }
    if (pj && pj.providers && revision === proxyMutationRev) {
      providerData = pj;
      providerIndexCache = providerProxyMap(providerData);
      providerDiag.indexed = providerIndexCache.size;
    } else {
      // 失败时保留上一次的索引，绝不清空。
      // 订阅节点只存在于 provider 接口里，/proxies 通常不含它们 —— 索引一清，
      // 整片节点就只剩名字、协议类型全变「未知」。而切换节点这类频繁操作
      // 会反复触发重新加载，provider 偶发一次超时就把整页信息搞坏，代价太大。
      providerDiag.indexed = providerIndexCache.size;
    }
    bumpDataRev();
    if (revision === proxyMutationRev && liveData && el.isConnected) renderProxyData(el);
  } catch (e) {
    if (loadId !== proxyLoadGeneration) return;
    // 旧版核心没有 provider API 时，普通 /proxies 节点仍然可以正常显示和测速。
    providerDiag = { ok: false, count: 0, indexed: providerIndexCache.size, error: String(e && e.message || e) };
    if (quietFirst && revision === proxyMutationRev && liveData && el.isConnected) renderProxyData(el);
  }
  if (loadId !== proxyLoadGeneration) return;
  loading = false;
  loadedOnce = true;
  if (revision !== proxyMutationRev && !liveData && el.isConnected) {
    // 失效（或更新的写操作）发生在这次加载途中：在途数据已作废且尚无数据，
    // 重新排一次加载，否则页面会停在空列表上直到下次切页。
    // 正常失败时 revision 一致，不走这里，不会循环重试。
    renderProxyPage(el);
    return;
  }
  if (el.isConnected && !liveData) renderProxyData(el);
  if (softPending) {
    softPending = false;
    if (el.isConnected) loadProxyData(el, true, true);
  }
}

export function renderProxyPage(el) {
  if (!el) return;
  if (coreIsStopped()) {
    // 停止态直出：不挂骨架、不排队、也不被在途加载挡住——进页面即见「内核未运行」。
    if (!el._proxyMounted) { el._proxyMounted = true; renderShell(el); }
    liveData = null;
    loadedOnce = true;
    renderProxyData(el);
    return;
  }
  if (!el._proxyMounted) {
    el._proxyMounted = true;
    renderShell(el);
    setProxySummary(el, '正在读取代理列表…');
    const body = el.querySelector('.proxy-groups');
    // 初始骨架同样遵守双排布局：首屏形态与数据落地后一致，不闪单列再跳双列
    const cols = proxyPrefs.twoColumn ? appendDualScaffold(body) : null;
    for (let i = 0; i < 3; i++) {
      const sk = skeletonGroup(0);
      if (cols) cols.children[i % 2].append(sk); else body.append(sk);
    }
  }
  // 点击处理栈不同步发请求；boot 的重复渲染复用待执行/在途加载。
  if (el._proxyScheduled || loading) return;
  el._proxyScheduled = true;
  requestAnimationFrame(() => setTimeout(() => {
    el._proxyScheduled = false;
    if (!el.isConnected) return;
    loadProxyData(el, !!liveData);
  }, 0));
}
