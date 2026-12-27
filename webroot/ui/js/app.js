import { createCollapseButton, syncCollapseButton, bindCollapsibleCard, animateDynamicCollapseBody } from './collapse-ui.js';
import { createConnectionModeTracker } from './connection-mode.js';
import { controller, patchMode, getConfigs, getConnections, restartService, subscribeTraffic, subscribeConnections } from './mihomo-api.js';
import { loadState, saveState } from './executor.js';
import { showUpdateAllProviders } from './subscription-actions.js';
// ============================================================
// Mihomo Box WebUI — 主程序
// ============================================================
import { h, state, DEMO, REMOTE, shell, cmdline, loadConfig, saveConfig, ntoast, selectCtl, segCtl, segSync, scanAnchorGraph, entryFieldAnchors, uiToast, confirmSheet, openSheet, openChildSheet, closeSheet, setSheetFooter, badge, note, groupTitle, card, chev, switchCtl, clearEl, readText, writeText, pickFileWithFeedback, copyText, hasSelectionIn, CONFIG_PATH, WORKDIR, MODDIR, RUNDIR, set, unset, get, subsSheet, shq, parseJsonLoose, lastJsonRepair, execBrief, uiLog, uiLogBuffer, uiLogDiskFailed, flushUiLogNow, clearUiLog, isInteracting, setBackgroundWorkPaused, bumpUiRev, uiRev, deepClone, anchorDefBlock, patchAnchorDefBlock, applyConfigDraft, commitConfigEdit, editConfigSource, flushConfigSource, parseConfigText, tidyMihomoConfig, onConfigDraftChange, onCoreConfigApplied, emitCoreConfigApplied, renderKeepScroll, setSaveBarSuppressed, b64ToUtf8, applyConfigText, captureServiceConfigToken, applyServiceConfigSnapshot, requestTransparentModeOnSave, marqueeText, observeMarqueeText } from './core.js';
import { mountSaveBar, focusTextInput, installTextInputHandling, installCloseOnEscape } from './core.js';
import { renderConfigHub, renderGeneral, renderDns, renderInbound, renderSniff, renderNtp, renderTunnels, renderExperimental, policyNames, setEbpfEnabled, setTunListenerEnabled, ebpfRoles } from './pages-config.js';
import { renderProxies, renderSubs, renderGroups, renderRules, renderRuleProviders, renderSubRules, quickAddRuleSheet, quickAddProcessRuleSheet } from './pages-flow.js';
import { renderCore } from './pages-core.js';
import { renderProxyPage, invalidateProxyData, refreshProxyDataSoft, renderConnectionProxyGroupCards, markCoreStarting, closeProxyMenu, closeProxyModal } from './page-proxies.js';
import { qrSvg } from './qr.js';
import { REMOTE as IS_REMOTE, getToken, setToken, probeAuth, setUnauthorizedHandler } from './kernelsu.js';

// 所有输入框统一在原生点按结束的同一次手势中请求聚焦。
// 不再拦截 touchstart、切换 readonly、延时 blur/focus 或把光标送到末尾。
installTextInputHandling();

document.addEventListener('DOMContentLoaded', boot);

// ================= 路由 =================
const pages = [...document.querySelectorAll('.page')];
const PAGE_RENDER = {};
let current = 'page-dashboard';
let pageStack = [];
// 切页平移方向的稳定语义（供 showPage 挂滑入类）：主页面互切按底栏 tab 的左右顺序——往更右的
// tab 走＝向左滑入，往更左的 tab 走＝向右滑入（乒乓连点必然左右交替，不会两跳同向）；
// 子页回主页面＝出来（向右）；进子页只向左；屏上返回键与手势返回置 navFlipBack 走向右。
const tabIdx = Object.create(null);
document.querySelectorAll('#tabbar .tab[data-page]').forEach((b, i) => { tabIdx[b.dataset.page] = i; });
let navFlipBack = false;
let navRaf = 0;
let navPending = false;
const scrollMem = {};   // 页面 id → 上次离开时的滚动位置：返回时原位续看，长列表不用重新滑
let navScrollTo = -1;   // 内容落位后要恢复的位置（-1 = 无待恢复）

// ============================================================
// 外部面板前台标志：面板内嵌层开着时，WebUI 侧所有周期性工作全部停摆。
// ------------------------------------------------------------
// 面板（zashboard 等）是跨域 iframe，但它与 WebUI 跑在同一个 WebView 里：同一条
// 渲染管线、同一颗 SoC、同一套 GPU/合成带宽。WebUI 若继续在后台干活，面板里每一次
// 滚动、每一次点节点都要和这些活抢帧预算，表现出来就是「面板内卡顿、点按反应慢」：
//   · 日志环每秒一次桥往返（httpd fork → sh → tail/grep → base64），是实打实的
//     进程创建 + IO，占的是同一颗 CPU；
//   · 状态心跳每 5 秒一次 shell + JSON 解析；
//   · 运行时长每秒一次 DOM 写入，触发样式重算与重绘；
//   · 状态点/扫描点/进度条上的常驻 CSS 动画一直在申请合成帧；
//   · 背景文档的 appbar/tabbar 带 backdrop-filter，任何重绘都要重算模糊。
// 处理方式：打开面板即静默（定时器空转跳过、DOM 不写、CSS 停绘制），关闭时一次性补齐。
// 注意：这里只是「不主动干活」，DOM、滚动位置、页面栈全部原样保留——
// 返回时依旧是零重载，改的只是后台的耗电与抢帧。
let panelForeground = false;
let panelResumeT = 0;     // 关闭面板后延迟补齐状态/日志的句柄（避开退场动画那一帧）
let panelScrollY0 = -1;   // 进面板时的文档滚动位置：关闭时按它摆回（见 closeExternalPanel）

const landedRev = {};   // 页面 id → 上次完整渲染时的内容代数
const landedAt = {};    // 页面 id → 上次渲染时间戳（60 秒 TTL：相对时间类文案到期重绘）
function rerenderCurrent() {
  if (PAGE_RENDER[current]) PAGE_RENDER[current](document.getElementById(current));
  landedRev[current] = uiRev();
  landedAt[current] = Date.now();
  afterRenderSettle();
}
function afterRenderSettle() {
  // 内容落位后再校一次滚动：重渲染会拉长内容，落位前的滚动常被钳回顶部
  if (navScrollTo >= 0) {
    const y = navScrollTo; navScrollTo = -1;
    if (Math.abs((window.scrollY || 0) - y) > 2) window.scrollTo({ top: y });
  }
  updateToTop();   // 重渲染后钳位/回位都可能不产生 scroll 事件，落位时补刷
  // 非概览页落地后软性补一次状态（8 秒节流）——延后到首个静默窗口再发：
  // 落地即发的话，回调正好砸进下一次点按的动画帧里（上版「每隔几秒」的来源之一）
  if (!DEMO && !panelForeground && current !== 'page-dashboard' && Date.now() - lastStatusFetchTs > 8000) {
    clearTimeout(idleStatusT);
    idleStatusT = setTimeout(() => {
      if (panelForeground) return;   // 等待期间面板开了：取消这次补刷，等关闭时统一补
      if (document.visibilityState !== 'visible' || userScrollingOrEditing()) return;   // 还在忙：放弃本次，落地时再排
      if (Date.now() - lastStatusFetchTs > 8000) refreshStatus(false, true);
    }, 1700);
  }
}
function pageIsFresh(id) {
  const el = document.getElementById(id);
  return !!(el && el.childElementCount > 0 && landedRev[id] === uiRev() && Date.now() - (landedAt[id] || 0) < 60000);
}

window.rerenderCurrent = rerenderCurrent;
function rerenderCurrentDeferred() {
  cancelAnimationFrame(navRaf);
  navRaf = requestAnimationFrame(() => requestAnimationFrame(() => {
    navPending = false;
    // 内容代数没变 → 目标页 DOM 仍是热的：跳过整页重渲染（来回切页从「每次落地重建一次」
    // 变为纯显隐切换；这正是「切换时顿一下」的最后一段——数百节点重建 + 样式重算撞在入场动画上）
    // 入站页的 TUN 卡片有「默认收起」的进入态；再次进入时必须重建，
    // 不能复用上次离开时已经展开的 DOM。
    if (pageIsFresh(current) && current !== 'page-c-inbound') {
      if (current === 'page-dashboard') {
        startDashLogLoop(); refreshDashboardConnectionMode();   // 热缓存落地也立即采样
        // 复用旧 DOM 时按钮态是上一次渲染时的快照：每次落地都按当前护栏重算一次，
        // 别让「保存/重启期间渲染出来的禁用态」跟着缓存一起被复用。
        paintDashboardProxyModeSelection();
        syncServiceRestartButtons();
        syncConfigTestButtons();
      }
      afterRenderSettle();
      return;
    }
    rerenderCurrent();
  }));
}

// 顶栏里那三个代理页专用按钮（⚡ 测速所有节点 / 〰 节点匹配诊断 / ⋯ 显示选项）只在
// 代理页显示。按钮由 page-proxies.js 挂在 #appbarProxyActions 里，切页时在这里统一收放；
// 容器跨页常驻，离开代理页前先收起还开着的 ⋯ 菜单，摘掉它的 document 级监听。
function syncProxyPageActions(id) {
  const slot = document.getElementById('appbarProxyActions');
  if (!slot) return;
  const onProxyPage = id === 'page-proxies';
  // 离开代理页：⋯ 菜单与双排展开浮层都收掉（浮层连同展开态一起清，再进来是干净列表）
  if (!onProxyPage) { closeProxyMenu(); closeProxyModal(); }
  slot.hidden = !onProxyPage;
}

function showPage(id) {
  // 导航优先：面板退场后尚未执行的管理器状态补读不能占住切页资源。
  if (panelResumeT) { clearTimeout(panelResumeT); panelResumeT = 0; }
  if (id === current && !navPending && document.getElementById(id) && !document.getElementById(id).hidden) { navFlipBack = false; return; }
  navPending = true;
  lastNavTs = Date.now();   // 切页突发计时：连续点导航栏时把桥留给动画（见 userScrollingOrEditing）
  const sec = document.getElementById(id);
  // 滚动位置记忆：**必须抢在显隐切换前**记录——旧页一 hidden，文档高度塌到新页尺寸，
  // 浏览器立刻把 scrollY 钳到新页可滚上限，那时再读记下的就是钳后的假位置（设置子页普遍
  // 被钳成 0，「没记住滚动」的根源）。记下位置后再切显隐；新页先跳到它的历史位置，
  // 内容落位后（afterRenderSettle）再补一次。
  scrollMem[current] = window.scrollY || window.pageYOffset || 0;
  // —— 切页平移方向：只在「从可见旧页真换了页」时挂类播放（首帧直落不动画）——
  pages.forEach(p => { p.classList.remove('slide-from-right', 'slide-from-left'); });
  const fromEl = current !== id ? document.getElementById(current) : null;
  let back = navFlipBack;
  navFlipBack = false;   // 标志即取即清，绝不让它漏到下一跳
  // 页面切换保留平移动画；管理器 WebView 的卡顿问题只通过减少桥请求处理，
  // 不在这里移除页面过渡效果。
  if (fromEl && !fromEl.hidden) {
    const a = tabIdx[current], b = tabIdx[id];
    if (a !== undefined && b !== undefined) back = b < a;            // 主页面↔主页面：tab 顺序定方向
    else if (b !== undefined && fromEl.dataset.parent) back = true;  // 子页直接点回主页面＝「出来」，算返回
    sec.classList.add(back ? 'slide-from-left' : 'slide-from-right');
  }
  // 标题/返回键先行。内核页、工具页和代理页首次构建较重：若先把空页揭开、再等双 rAF
  // 才填充内容，Android 管理器 WebView 会在平移过程中先画一帧空白，再突然出现整页，
  // 看起来就是「眨眼 / 淡入淡出」。这些页在切换前就于 hidden 状态完成预热构建，
  // 然后再揭开 —— 不用等到落在当前页才加载数据，页面本身的平移动画仍然保留。
  // 配置页等轻页继续走原来的双 rAF 路径。
  document.getElementById('pageTitle').textContent = sec.dataset.title || 'Mihomo Box';
  document.getElementById('pageSubtitle').textContent = sec.dataset.sub || '';
  document.getElementById('backBtn').hidden = !sec.dataset.parent;
  syncProxyPageActions(id);
  current = id;
  if (id !== 'page-c-source' && srcEditor && srcEditor.find) srcEditor.find.close();   // 离开配置编辑页：查找面板一并收起
  // showPage 会先按页面 data-sub 重置副标题；回到主页时立即用最新状态恢复内核版本，
  // 不依赖主页是否刚好触发一次重渲染。
  if (id === 'page-dashboard' && state.status) {
    const st = state.status;
    const key = currentCoreKey(st);
    syncDashboardSubtitle(currentCoreName(st), st.current_ver || st[key + '_ver'] || '');
  }
  // Remember whether proxies was mounted before prebuild; first visits use the
  // normal initial load and should not launch a duplicate refresh below.
  const proxyWasMounted = !!sec._proxyMounted;
  // 代理页、内核页和工具页在切换前预构建：首次落地即可同步画出内容，
  // 预构建后揭开时第一帧就不是空白，切换平滑秒开。
  const prebuild = !DEMO
    && (id === 'page-core' || id === 'page-tools' || id === 'page-proxies')
    && PAGE_RENDER[id] && !pageIsFresh(id);
  if (prebuild) {
    try {
      PAGE_RENDER[id](sec);
      landedRev[id] = uiRev();
      landedAt[id] = Date.now();
    } catch (e) {
      // 构建失败时仍让原有 deferred 路径重试，不阻断导航。
      console.warn('page prebuild failed', id, e);
    }
  }
  // 内容已经预热后再显隐，切页平移时第一帧就是完整页面；轻页仍先显示空壳再双 rAF 渲染。
  pages.forEach(p => { p.hidden = p.id !== id; });
  // The proxy page is intentionally kept mounted while other tabs are shown, so its
  // generic page-render TTL can otherwise preserve old delay history on return.
  // Refresh the live snapshot on every actual navigation back to proxies; this is a
  // data reload only and does not launch active latency tests.
  if (id === 'page-proxies' && proxyWasMounted) refreshProxyDataSoft(true);
  navScrollTo = Math.max(0, scrollMem[id] | 0);
  window.scrollTo({ top: navScrollTo });
  updateToTop();   // 位置没变则无滚动事件，切页落地时顺带刷一次按钮
  rerenderCurrentDeferred();
}

// ============================================================
// 手势返回接管（History API）：进入子页压一条历史，系统返回手势/返回键
// 会先弹回上一层页面，而不是直接退出 WebUI；主页面切换时把欠着的子页
// 历史条目异步清掉（history.go(-depth)），弹无可弹才交还宿主自然退出。
// 返回统一由 popstate 驱动，与屏上返回按钮共用同一条路，栈与历史不分叉。
// ============================================================
const HIST_OK = typeof history !== 'undefined' && typeof history.pushState === 'function';
let popSuppress = 0;   // 待吞掉的历史回退数（主页面切换清栈时用，累计计数）
let popSuppressUntil = 0;   // 计数只在这个短窗口内有效，过期作废——防止在途吞掉正常返回
function histPin(id) { if (HIST_OK) { try { history.replaceState({ mb: id }, ''); } catch (e) {} } }
function histPush(id) { if (HIST_OK) { try { history.pushState({ mb: id }, ''); } catch (e) {} } }
function histTrim(depth) {
  if (!HIST_OK) return;
  if (Date.now() >= popSuppressUntil) popSuppress = 0;   // 上一窗口的尾数过期作废
  popSuppress += depth;                                    // 连发清栈时累计，保证每笔回退都被吞
  popSuppressUntil = Date.now() + 600;
  if (depth > 0) { try { history.go(-depth); } catch (e) { popSuppress = 0; } }
}
function syncTabActive(id) {
  // 底栏高亮用 .active（旧类名）与 .on（新 UI 的类名）双写：CSS 两条都认，
  // 现有测试与手势返回路径都不必知道皮肤换过。
  document.querySelectorAll('.tab').forEach(t => {
    const on = t.dataset.page === id;
    t.classList.toggle('active', on);
    t.classList.toggle('on', on);
  });
  // 底栏滑块跟着走：手势返回、屏上返回、程序内 navTo 都不经过 tab 的 pointer 流程，
  // 不在这里同步的话滑块会停在上一格（视觉上「高亮已换、药丸没动」）。
  const i = tabIdx[id];
  if (i !== undefined && typeof window.__tabIndSnap === 'function') window.__tabIndSnap(i);
}
histPin(current);   // 钉底：首个条目永远携带页 id，重载/回退后状态可复原
window.addEventListener('popstate', (e) => {
  // 外部面板刷新流程里自己发起的那次 back() 本该只退回 iframe 的条目；若反而弹到了这里，
  // 说明已越过面板条目 —— 不是用户要关面板，交给守卫压回条目并改走兜底重载
  if (externalPanelRefreshPop()) return;
  // 外部面板内嵌层开着时：这次回退只用来关面板，页面栈与页面本身都不动
  // （面板打开时压了一条历史，所以返回键/手势先落到这里，不会把 WebUI 弹走）
  if (closeExternalPanel(true)) return;
  if (popSuppress > 0 && Date.now() < popSuppressUntil) {   // 我们自己发起的清栈回退：吞掉，不切页
    if (--popSuppress === 0) histPin(current);
    return;
  }
  popSuppress = 0;
  const t = e.state && e.state.mb;
  if (!t) { histPin(current); return; }          // 弹到底前夹生的 null 条目：补钉原地
  if (t === current) return;                     // 同页往返：无事发生
  const el = document.getElementById(t);
  if (!el) { histPin(current); return; }         // 未知 id（旧版本残留条目）：补钉忽略
  const i = pageStack.lastIndexOf(t);
  if (i >= 0) pageStack.length = i;              // 回到栈中层：截断上层
  else if (!el.dataset.parent) pageStack = [];   // 回到主页面：清栈
  if (!el.dataset.parent) syncTabActive(t);      // 落到主页面：tab 高亮跟着走，别留在旧页上
  navFlipBack = true;                            // 手势返回＝返回向：向右滑入
  showPage(t);
});

function navTo(id) {
  if (id === current && !navPending) return;
  const sec = document.getElementById(id);
  if (sec.dataset.parent) { pageStack.push(current); histPush(id); }   // 子页：压一条历史给手势返回用
  // 主页面则清空栈（并把欠着的子页历史条目一并清掉，回到主页面后返回应退出而非翻旧页）
  if (!sec.dataset.parent) {
    histTrim(pageStack.length);
    pageStack = [];
    histPin(id);   // 底条目跟着主页面走：子页往回弹时 popstate 才能报出正确的「上一层」
    syncTabActive(id);   // 先切高亮，视觉反馈不等待后续渲染
  }
  showPage(id);
}
window.navTo = navTo;

document.getElementById('backBtn').onclick = () => {
  navFlipBack = true;   // 屏上返回＝返回向：新页向右滑入
  // 与系统返回手势同路：历史条目在账上就交给 popstate 驱动切页，栈/历史不分叉
  if (HIST_OK && history.state && history.state.mb === current) { history.back(); return; }
  const back = pageStack.pop();
  if (back) {
    if (!document.getElementById(back).dataset.parent) syncTabActive(back);
    showPage(back);   // 兜底：无历史可弹（异常态）就地回父页
  }
};
// ================= 底栏：胶囊滑块（仿 KernelSU 的 GlassNavigationBar） =================
// 行为与 KernelSU 一致：
//   按下     → 胶囊移到手指所在的格，颜色加深到按压色；
//   按住横向拖动 → 胶囊跟着手指走，两端夹住、不越过最外侧的格；跨过格线时预览即将选中的格；
//   松手     → 选中松手位置所在的格并切页。轻点即按下并松开那一格。
// 几何对齐 KernelSU：内容左右各留 8dp；胶囊上下各收 3dp（CSS）；两侧各比格宽多 5dp（IndicatorOverhang）。
// 为什么用底栏自己的 pointer 事件而不是每个 tab 的 click：拖动要在整条栏上跟踪手指，
// 并且要在松手那一刻才决定选中哪一格；click 只在「按下和抬起在同一格」时才有，无法支持拖动。
const TABBAR_PAD_X = 8, TABBAR_INSET_Y = 3, TABBAR_OVERHANG = 5, TABBAR_SLOP = 8;
const tabbarEl = document.getElementById('tabbar');
const tabInd = document.getElementById('ind');
const tabEls = [...document.querySelectorAll('#tabbar .tab')];
let indIdx = Math.max(0, tabEls.findIndex(t => t.classList.contains('active')));  // 胶囊停在第几格
let barDown = null;     // 进行中的按压：{ id, downX, grab, pressedIdx, dragging }

// 宽屏侧栏模式下胶囊被隐藏、底栏是竖排：不接管指针，保持原来的点击切页
function barHorizontal() {
  return !!tabInd && getComputedStyle(tabInd).display !== 'none';
}
function barSlotW() {
  return Math.max(0, (tabbarEl.clientWidth - TABBAR_PAD_X * 2) / tabEls.length);
}
function barSlotLeft(i) { return TABBAR_PAD_X + i * barSlotW() - TABBAR_OVERHANG; }
function barIndexAt(x) {
  const w = barSlotW();
  if (w <= 0) return indIdx;
  return Math.min(tabEls.length - 1, Math.max(0, Math.floor((x - TABBAR_PAD_X) / w)));
}
function placeInd(left) {
  if (!tabInd) return;
  tabInd.style.width = (barSlotW() + TABBAR_OVERHANG * 2) + 'px';
  tabInd.style.transform = `translateX(${left.toFixed(2)}px)`;
}
function setPressedTab(i) {
  tabEls.forEach((t, k) => t.classList.toggle('press', k === i));
}
// 手势结束：胶囊带着过渡滑到选中格（CSS 过渡负责弹性）
function barAnimateTo(i) {
  indIdx = i;
  placeInd(barSlotLeft(i));
}
// 供 showPage / 手势返回 / 键盘切页同步胶囊：不播放「从左端滑过来」，直接落位。
// 已经在目标格就直接返回——松手时胶囊正带着过渡滑向这里，不能在这一刻被瞬间拉过去。
function indSnap(i) {
  if (i === indIdx || !tabInd) { indIdx = i; return; }
  indIdx = i;
  tabInd.classList.add('snap');
  placeInd(barSlotLeft(i));
  requestAnimationFrame(() => tabInd.classList.remove('snap'));
}
// 视口尺寸变化（旋转、侧栏切换）：按当前格重新摆放，不做过渡
function barReposition() {
  if (!tabInd) return;
  tabInd.classList.add('snap');
  placeInd(barSlotLeft(indIdx));
  requestAnimationFrame(() => tabInd.classList.remove('snap'));
}

tabbarEl.addEventListener('pointerdown', (e) => {
  if (!barHorizontal() || e.button !== 0) return;
  const x = e.clientX - tabbarEl.getBoundingClientRect().left;
  const pressedIdx = barIndexAt(x);
  barDown = { id: e.pointerId, downX: x, grab: 0, pressedIdx, dragging: false };
  // 捕获指针：手指滑出栏外也能收到抬起事件，不会卡在按压态
  try { tabbarEl.setPointerCapture(e.pointerId); } catch (_) {}
  tabbarEl.classList.add('pressing', 'dock-press');
  setPressedTab(pressedIdx);
  placeInd(barSlotLeft(pressedIdx));
});
tabbarEl.addEventListener('pointermove', (e) => {
  const g = barDown;
  if (!g || e.pointerId !== g.id) return;
  const x = e.clientX - tabbarEl.getBoundingClientRect().left;
  if (!g.dragging) {
    if (Math.abs(x - g.downX) < TABBAR_SLOP) return;   // 未过滑动阈值：仍算按下/点击
    g.dragging = true;
    // 抓住的位置：按下时手指相对胶囊的偏移。之后胶囊按这个偏移跟手，不会突然跳到手指正下方
    g.grab = g.downX - barSlotLeft(g.pressedIdx);
    tabInd.classList.add('dragging');
  }
  const minLeft = barSlotLeft(0), maxLeft = barSlotLeft(tabEls.length - 1);
  placeInd(Math.min(maxLeft, Math.max(minLeft, x - g.grab)));
  const next = barIndexAt(x);
  if (next !== g.pressedIdx) { g.pressedIdx = next; setPressedTab(next); }
});
// 诊断快照：底栏/主题按钮失灵时记下可能卡住的状态（只在异常时调用，不影响行为）
function uiStateSnap(extra = {}) {
  const sheet = document.getElementById('sheetMask');
  const bar = tabbarEl && tabbarEl.getBoundingClientRect();
  const top = bar ? document.elementFromPoint(bar.left + bar.width / 2, bar.top + bar.height / 2) : null;
  const desc = (el) => !el ? 'null' : (el.id ? '#' + el.id : el.tagName + '.' + String(el.className.baseVal ?? el.className).split(' ')[0]);
  return Object.assign({
    current, navPending, lastNavAgoMs: Date.now() - lastNavTs,
    pembed: !!pembedState, panelFg: panelForeground,
    htmlCls: document.documentElement.className,
    sheetMaskVisible: !!(sheet && !sheet.hidden),
    activeTab: (tabEls.find(t => t.classList.contains('active')) || {}).dataset?.page || '',
    barDown: !!barDown, barDragging: !!(barDown && barDown.dragging),
    tabbarHit: desc(top), vis: document.visibilityState,
  }, extra);
}
function barEnd(e, cancelled) {
  const g = barDown;
  if (!g || e.pointerId !== g.id) return;
  barDown = null;
  tabbarEl.classList.remove('pressing', 'dock-press');
  if (tabInd) tabInd.classList.remove('dragging');
  setPressedTab(-1);
  if (cancelled) { barAnimateTo(indIdx); uiLog('warn', '底栏手势被系统取消', JSON.stringify(uiStateSnap())); return; }
  const x = e.clientX - tabbarEl.getBoundingClientRect().left;
  const sel = barIndexAt(x);
  barAnimateTo(sel);
  const t = tabEls[sel];
  if (t && !t.classList.contains('active')) {
    navTo(t.dataset.page);
    // 点了却没切过去：一帧后检查，记下当时的状态
    const want = t.dataset.page;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (current !== want) uiLog('warn', '底栏点击未切页', JSON.stringify(uiStateSnap({ want })));
    }));
  }
}
tabbarEl.addEventListener('pointerup', (e) => barEnd(e, false));
tabbarEl.addEventListener('pointercancel', (e) => barEnd(e, true));

// 键盘 / 读屏触发的 click（detail 为 0）仍走这里；鼠标与触摸的点击已由上面的指针流程处理。
tabEls.forEach((t) => {
  t.addEventListener('click', (e) => {
    if (barHorizontal() && e.detail > 0) return;
    navTo(t.dataset.page);
  });
});
window.addEventListener('resize', barReposition, { passive: true });
barReposition();
window.__tabIndSnap = indSnap;   // 供 showPage/手势返回同步滑块（不经点击的切页）

// ================= 手势滑动（所有页面） =================
// 主页面（底栏四项）：左滑切到右边一个主页面，右滑切到左边一个（不环绕，到头即停）。
// 子页：右滑返回上一层（与屏上返回键同路，历史栈不分叉）；子页左滑不做任何事。
// 以下情况不接管，保持原样：
//   · 起点距屏幕左右边缘 24px 内（让给系统返回手势）；
//   · 起点在输入框、文本编辑器、底栏、弹层上，或在可横向滚动的元素内（横向滑动归它自己）；
//   · 有底部弹层、外部面板、切页动画进行中，或多指触摸；
//   · 纵向为主的滑动（让给竖向滚动），或水平位移不足 / 手势过慢。
const SWIPE_MIN_DX = 64, SWIPE_RATIO = 2.2, SWIPE_EDGE = 24, SWIPE_MAX_MS = 700;
const SWIPE_SKIP = 'input, textarea, select, [contenteditable], .cm-editor, .tabbar, .sheet, .sheet-mask, [data-no-swipe]';
let swipeG = null;
function swipeInHorizontalScroller(el) {
  for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    if (n.scrollWidth - n.clientWidth > 4) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}
function swipeBlocked() {
  if (navPending || pembedState) return true;
  const mask = document.getElementById('sheetMask');
  return !!(mask && !mask.hidden);
}
document.addEventListener('touchstart', (e) => {
  swipeG = null;
  if (e.touches.length !== 1 || swipeBlocked()) return;
  const t = e.touches[0];
  if (t.clientX < SWIPE_EDGE || t.clientX > window.innerWidth - SWIPE_EDGE) return;
  const target = e.target;
  if (!(target instanceof Element)) return;
  if (target.closest(SWIPE_SKIP) || swipeInHorizontalScroller(target)) return;
  swipeG = { x: t.clientX, y: t.clientY, t: Date.now() };
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (swipeG && e.touches.length !== 1) swipeG = null;   // 变成多指（缩放等）就放弃
}, { passive: true });
document.addEventListener('touchcancel', () => { swipeG = null; }, { passive: true });
document.addEventListener('touchend', (e) => {
  const g = swipeG;
  swipeG = null;
  if (!g || e.changedTouches.length !== 1 || swipeBlocked()) return;
  if (Date.now() - g.t > SWIPE_MAX_MS) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - g.x, dy = t.clientY - g.y;
  if (Math.abs(dx) < SWIPE_MIN_DX || Math.abs(dx) < Math.abs(dy) * SWIPE_RATIO) return;
  if (tabIdx[current] === undefined) {
    // 子页：右滑＝返回（走屏上返回键同一条路，历史与栈一致）
    const back = document.getElementById('backBtn');
    if (dx > 0 && back && !back.hidden) back.click();
    return;
  }
  const ids = [...document.querySelectorAll('#tabbar .tab[data-page]')].map(b => b.dataset.page);
  const next = ids.indexOf(current) + (dx < 0 ? 1 : -1);
  if (next < 0 || next >= ids.length) return;
  navTo(ids[next]);
}, { passive: true });

// ================= 主题 =================
const themeBtn = document.getElementById('themeBtn');
function applyTheme(t) {
  const v = t || localStorage.getItem('theme') || 'auto';
  const dark = v === 'dark' || (v === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  // 同步浏览器状态栏/地址栏底色。取 CSS 变量 --bg 的真实值，
  // 避免这里写死的颜色与主题表脱节。
  const mc = document.getElementById('themeColor');
  if (mc) {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (bg) mc.setAttribute('content', bg);
  }
  // WebView 主题重绘有时不触发 window.resize；显式让正在打开的 IPPure iframe
  // 在主题样式落定后重算宽度/缩放，避免切主题后仍沿用旧尺寸。
  const embedded = pembedState;
  if (embedded?.resizeFrame) {
    const sync = () => { if (pembedState === embedded) embedded.resizeFrame(); };
    requestAnimationFrame(() => { sync(); requestAnimationFrame(sync); });
    setTimeout(sync, 180);
  }
}
themeBtn.onclick = () => {
  // 长按已经打开了外观弹窗：这次抬起不再切主题
  if (themeLongFired) { themeLongFired = false; return; }
  // 弹窗开着时点主题按钮：只收起弹窗，不切主题
  if (themePop && !themePop.hidden) { closeThemePop(); return; }
  const cur = localStorage.getItem('theme') || 'auto';
  const next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
  localStorage.setItem('theme', next);
  applyTheme(next);
  uiToast('主题：' + ({ auto: '跟随系统', light: '浅色', dark: '深色' }[next]));
};
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());

// ================= 模块设置（顶栏齿轮） =================
// TUN 热点共享状态短串 → 可读文本（scripts/mihomo.sh 的 tun_hotspot 字段）
// 格式: off | pending | on:iface=mihomo:v6=off:mode=proxy|direct
function tunHsStatusText() {
  const v = state.status && state.status.tun_hotspot;
  if (!v || v === 'off') return '当前状态：TUN 未启用，开关暂不生效';
  if (v === 'pending') return '当前状态：TUN 已开启，等待网卡就绪…';
  const m = /^on:iface=([^:]+):v6=(on|off):mode=(proxy|direct|fb)$/.exec(v);
  if (!m) return '当前状态：' + v;
  if (m[3] === 'fb') return '当前状态：⚠️ 直连未生效（已回退代理）——点开关旁「诊断 TUN 热点」按钮排查';
  if (m[3] === 'direct') return `当前状态：TUN ${m[1]} 运行中，共享客户端 IPv4 直连（绕过内核；v6 已拦截）`;
  return `当前状态：TUN ${m[1]} 运行中，共享客户端流量走内核代理`;
}

// Tproxy 状态短串 → 可读文本（scripts/mihomo.sh 的 tproxy_state 字段）
// 格式: off | standby | pending | on:port=7894:v6=off:app=all
//       on:port=7894:v6=off:app=include:apps=3[:fb] | holding:port=7894:v6=off:2/6:app=exclude:apps=2[:fb]
// :app 段缺失视为 all（兼容旧版状态文件）；fb = 名单暂未生效、已按全部代理
function tproxyStatusText() {
  const v = state.status && state.status.tproxy_state;
  if (!v || v === 'off') return '当前状态：未开启，流量接管方式由配置决定（TUN / eBPF 等）';
  if (v === 'standby') return '当前状态：已开启，内核未运行——启动内核后自动安装转发规则';
  if (v === 'pending') return '当前状态：已开启，但规则未生效（内核未运行，或没识别到 TProxy 端口／端口未监听）——流量仍是直连。点开关旁「诊断 Tproxy」按钮看具体原因';
  // 应用名单后缀 → 可读文本（app=期望名单，apps=包数，fb=名单暂未生效已按全部代理）
  const appText = (mode, n, fb) => {
    if (fb) return '（应用名单暂未生效：已按全部应用代理，名单就绪后自动切换；点开关旁「诊断 Tproxy」按钮看详情）';
    if (mode === 'include') return `，仅代理名单内 ${n} 个应用（名单复用 TUN 页「仅代理以下应用」）`;
    if (mode === 'exclude') return `，名单内 ${n} 个应用直连、其余走代理（名单复用 TUN 页「排除以下应用」）`;
    return '';
  };
  const h = /^holding:port=(\d+):v6=(on|off):(\d+)\/(\d+)(?::app=(all|include|exclude)(?::apps=(\d+))?(:fb)?)?$/.exec(v);
  if (h) return `当前状态：TPROXY :${h[1]} 转发中${h[2] === 'on' ? '（含 IPv6）' : ''}（内核端口暂未响应 ${h[3]}/${h[4]}，规则保留中，代理不受影响）${appText(h[5] || 'all', h[6] || '0', h[7])}`;
  const m = /^on:port=(\d+):v6=(on|off)(?::app=(all|include|exclude)(?::apps=(\d+))?(:fb)?)?$/.exec(v);
  if (!m) return '当前状态：' + v;
  return `当前状态：TPROXY :${m[1]} 转发中${m[2] === 'on' ? '（含 IPv6）' : ''}，透明模式互斥在每次启动时校验${appText(m[3] || 'all', m[4] || '0', m[5])}`;
}

// TProxy 关闭后，TUN 与 eBPF 都是透明接管方式，不应让用户无提示地恢复成两者同时开启。
// 选择会更新当前配置并立即保存重启：TUN 选项开启 tun.enable 并把 eBPF 两个角色开关置 false，eBPF 选项反之。
function showTransparentModePicker() {
  let busy = false;
  const apply = async (mode, close) => {
    if (busy) return;
    if (mode === 'ebpf' && state.status && state.status.core === 'official') {
      uiToast('当前官方内核不支持 eBPF，请先切换到 liuran001 或 jieluojun 分支内核', 3600);
      return;
    }
    busy = true;
    setSaveBarSuppressed(true);
    try {
      // 先切 eBPF，再改 tun.enable：setEbpfEnabled() 可能重解析源码，顺序反过来会覆盖 tun 草稿。
      if (!setEbpfEnabled(mode === 'ebpf')) {
        uiToast('eBPF 配置未能切换，已保留当前配置', 3600);
        return;
      }
      const wantTun = mode === 'tun';
      if (!setTunListenerEnabled(wantTun)) {
        uiToast('TUN 监听器配置未能切换，已保留当前配置', 3600);
        return;
      }
      if (get(state.cfg, 'tun.enable') !== wantTun) set(state.cfg, 'tun.enable', wantTun);
      close();
      uiToast(mode === 'tun' ? '正在保存 TUN 配置并重启服务…' : '正在保存 eBPF 配置并重启服务…', 3000);
      beginOpToast();
      const pickMsg = mode === 'tun' ? '✅ TUN 已启用，服务已重启' : '✅ eBPF 已启用，服务已重启';
      // 保存后会重启内核：完成提示等新核起表那一帧（与 00:00 同屏）
      armUpToast(pickMsg);
      const ok = await saveConfig({ silent: true, restart: true });
      if (!ok) { dropPendingUpToast(); uiToast('配置未能保存，已保留草稿，请检查后重试', 4200); }
    } catch (e) {
      dropPendingUpToast();
      uiToast('配置未能保存：' + ((e && e.message) || e), 4200);
    } finally {
      setSaveBarSuppressed(false);
      busy = false;
    }
  };
  const close = openSheet('选择透明代理方式',
    note('TProxy 已关闭。请选择接下来使用的透明接管方式；TUN 与 eBPF 不建议同时开启。选择后会立即保存配置并重启服务。'),
    h('div', { class: 'optlist', style: 'margin-top:10px' },
      (() => {
        const row = h('div', { class: 'opt', style: 'cursor:pointer' },
          h('span', { class: 'radio' }),
          h('div', { class: 'li-main' },
            h('div', { class: 'li-title', text: 'TUN 接管' }),
            h('div', { class: 'li-sub', text: '开启 tun.enable，把 eBPF 的 local/shared.enable 置为 false（参数保留）' })));
        row.onclick = () => apply('tun', close);
        return row;
      })(),
      (() => {
        const row = h('div', { class: 'opt', style: 'cursor:pointer' },
          h('span', { class: 'radio' }),
          h('div', { class: 'li-main' },
            h('div', { class: 'li-title', text: 'eBPF 入站' }),
            h('div', { class: 'li-sub', text: '关闭 tun.enable，把 eBPF 的 local/shared.enable 置为 true' })));
        row.onclick = () => apply('ebpf', close);
        return row;
      })(),
    ),
    h('button', { class: 'btn block', text: '稍后选择', style: 'margin-top:12px', onclick: () => close() }),
  );
  return close;
}

// ================= 顶栏「配置源码」按钮 =================
// 源码编辑器常驻在工具页之外（全局单例），这个按钮在任何页面都能把它拉起来。
const srcBtn = document.getElementById('srcBtn');
if (srcBtn) srcBtn.onclick = () => openSourceSheet();

const modSettingsBtn = document.getElementById('modSettingsBtn');
if (modSettingsBtn) modSettingsBtn.onclick = () => {
  modSettingsBtn.classList.remove('gear-spin');
  void modSettingsBtn.offsetWidth;
  modSettingsBtn.classList.add('gear-spin');
  const st = state.status || {};
  const asOn = st.autostart !== 'false';       // 默认开启（后端 get_setting autostart true）
  const hsOn = st.hotspot_proxy !== 'false';   // 默认开启
  const v6On = st.system_ipv6 === 'true';      // 默认关闭（后端 get_setting system_ipv6 false）
  const tpOn = st.tproxy === 'true';           // 默认关闭
  // 「当前状态：…」与首选 APN 这类状态行，字号／颜色／字重一律跟上面的说明文字走：
  // 直接挂同一个 .f-desc 类（12px / var(--text-3) / weight 400），只额外留 10px 上间距，
  // 这样以后改说明文字样式，状态行自动跟着变，不会再各自跑偏。
  const STATUS_LINE_CLASS = 'f-desc';
  const STATUS_LINE_STYLE = 'margin-top:10px';
  // 状态未读到之前先显示「读取中…」（不能拿默认值冒充真值：例如 TUN 状态未知时不能写「未启用」）。
  // 与首选 APN 行一样预留两行高度（.mod-settings-state-status），读到真值后弹窗高度不跳动。
  const STATE_LINE_CLASS = `${STATUS_LINE_CLASS} mod-settings-state-status`;
  const hsStatus = h('div', { class: STATE_LINE_CLASS, style: STATUS_LINE_STYLE,
    text: state.status && state.status.tun_hotspot != null ? tunHsStatusText() : '当前状态：读取中…' });
  const tpStatus = h('div', { class: STATE_LINE_CLASS, style: STATUS_LINE_STYLE,
    text: state.status && state.status.tproxy_state != null ? tproxyStatusText() : '当前状态：读取中…' });
  // 「系统 IPv6」说明：一句话讲清当前状态做了什么，切换时当场改写（不留旧态文案）。
  // 只保留用户能感知的事实：哪些网卡禁用 / APN 协议 / 配置文件里的开关 / IMS 不受影响。
  const v6DescText = on => on
    ? '已开启：系统 IPv6 保持可用，配置文件中的 IPv6 开关同步打开，Wi-Fi 与蜂窝网卡均可使用 IPv6。代理运行中会自动重启以生效'
    : '已关闭（默认）：Wi-Fi 等非蜂窝网卡禁用 IPv6，上网 APN 协议改为仅 IPv4，配置文件中的 IPv6 开关同时关闭；不影响 IMS 高清通话与短信。代理运行中会自动重启以生效';
  const v6DescMain = h('span', { text: v6DescText(v6On) });
  // 首选 APN 的协议状态（紧跟在说明文字下一行）：系统 IPv6=关 时后端会把上网 APN 的
  // protocol / roaming_protocol 改成仅 IPv4，这里把「现在到底是不是 IPv4」直接摆出来。
  // content 查询每次要拉起一个 JVM，所以只在弹层打开与切换 IPv6 后各取一次，
  // 绝不放进 1.5 秒一次的 mod-state 轮询。
  // 与 TUN 热点 / Tproxy 的「当前状态：…」同款样式：单独一行、跟说明文字同字号同色，
  // 与说明文字之间留 10px 上间距（不是紧贴在说明最后一行下面）。
  const APN_LINE_STYLE = STATUS_LINE_STYLE;
  const apnStatus = h('div', { class: `${STATUS_LINE_CLASS} mod-settings-apn-status`, style: APN_LINE_STYLE, text: '首选 APN：读取中…' });
  // Android 的 APN protocol 取值是 IP / IPV6 / IPV4V6（老 ROM 也有 IPV4）：
  // 「IP」就是仅 IPv4，直接印 IP 会让人以为没读出来。
  const apnProtoName = v => {
    const t = String(v || '').trim().toUpperCase();
    if (t === 'IPV4V6' || t === 'IPV4/IPV6') return 'IPv4/IPv6';
    if (t === 'IPV4' || t === 'IP') return 'IPv4';
    if (t === 'IPV6') return 'IPv6';
    return t || '未知';
  };
  const apnLineText = j => {
    if (!j) return '首选 APN：读取失败';
    if (!j.content) return '首选 APN：系统缺少 content 命令，无法读取';
    const items = Array.isArray(j.items) ? j.items : [];
    if (!items.length) return '首选 APN：未查询到（多卡/定制 ROM 可能如此）';
    return items.map(it => '首选 APN「' + String(it.apn || ('id=' + (it.id || '?'))) + '」：协议 '
      + apnProtoName(it.protocol) + '，漫游 ' + apnProtoName(it.roaming)).join('；');
  };
  // 两段式：先用后端缓存秒开（纯文件读，不起 JVM），随后再真查刷新。
  // content 查询每次都要拉起一个 JVM（0.3~1s），等它回来才显示就等于「打开设置先卡一秒」。
  //
  // opts.tries / opts.gap：刚切完系统 IPv6 时用「多读几轮」。原因是 APN 协议的改写
  // 是 content update 写库 + 重新附着数据，库写进去到 content query 读出来之间可能
  // 还有几秒延迟（甚至重启内核期间 JVM 起得很慢、一次 20s 超时被掐掉），只读一次就
  // 很容易把改动前的协议留在界面上——用户看到的就是「关了 IPv6，APN 还写着 IPv4/IPv6」。
  // opts.expect(txt)：这一轮读到什么才算「已经翻篇」（例如关掉 IPv6 时期望不再出现
  // IPv6）。关闭 IPv6 时可重试到目标值；开启后的 Provider 查询在设置命令完成后直接采用首个新鲜结果。
  let apnStatusReadSeq = 0;
  const refreshApnStatus = async (opts) => {
    const readSeq = ++apnStatusReadSeq;
    const isCurrentRead = () => readSeq === apnStatusReadSeq && modSheetAlive();
    const tries = Math.max(1, (opts && opts.tries) || 1);
    const gap = (opts && opts.gap) || 1500;
    const expect = (opts && opts.expect) || null;
    if (DEMO) { apnStatus.textContent = '首选 APN：演示模式下不可读取'; return; }
    let painted = false;
    let cached = null;
    // IPv6 切换后跳过缓存，避免先把变更前的协议显示为当前值。
    if (!(opts && opts.fresh)) {
      try {
        const c = await cmdline('apn4-json cached', { timeout: 5000 });
        if (!isCurrentRead()) return;
        const jc = parseJsonLoose(c && c.stdout);
        if (jc && Array.isArray(jc.items) && jc.items.length) {
          cached = apnLineText(jc); apnStatus.textContent = cached; painted = true;
        }
      } catch (e) { /* 没有缓存就走真查 */ }
    }
    let prev = null;
    let lastObserved = '';
    for (let i = 0; i < tries; i++) {
      if (i > 0) {
        // 弹层被关/被换掉，或有更新的 APN 刷新接管：旧请求不再读写界面。
        if (!isCurrentRead()) return;
        await new Promise(res => setTimeout(res, gap));
      }
      let txt = '';
      try {
        const r = await cmdline('apn4-json refresh', { timeout: 20000 });
        if (!isCurrentRead()) return;
        const j = parseJsonLoose(r && r.stdout);
        if (j && j.ok) txt = apnLineText(j);
      } catch (e) { /* 超时/被杀：下一轮再试 */ }
      if (!isCurrentRead()) return;
      if (!txt) { prev = null; continue; }
      painted = true;
      lastObserved = txt;
      if (opts && opts.acceptFirst) { apnStatus.textContent = txt; return; }
      if (expect) {
        if (expect(txt)) { apnStatus.textContent = txt; return; } // 已确认达到切换目标
      } else {
        if (prev !== null && txt === prev && (!(opts && opts.fresh) || i === tries - 1)) {
          apnStatus.textContent = txt; return; // 切换后读完整轮次，最后两次一致才确认
        }
        if (i === 0 && tries > 1 && txt === cached) return; // 与缓存一致＝没变化
      }
      if (!(opts && opts.fresh)) apnStatus.textContent = txt;
      prev = txt;
    }
    if (!painted) apnStatus.textContent = '首选 APN：读取失败';
    else if (opts && opts.fresh) apnStatus.textContent = '首选 APN：尚未确认（最新查询：' + lastObserved.replace(/^首选 APN：?\s*/, '') + '）';
  };
  // 诊断按钮工厂（Tproxy / TUN 热点各一个）：与配置源码弹窗一致的圆形诊断
  // 按钮（btn sm circle + 脉搏图标），放在各自开关的左旁。不生效时靠人猜很
  // 慢，一键跑后端诊断，把关键状态全部打出来，可直接复制给开发者。以前
  // 热点回退文案写的是「请到工具页执行 tun-hotspot-diag」——但工具页根本
  // 没有这个入口，属于断链指引；现在按钮就在开关旁，文案直接指向它。
  const makeDiagBtn = (label, cmd, sheetTitle) => {
    const btn = h('button', {
      class: 'btn sm circle', title: label, 'aria-label': label,
      html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l2 7 4-14 2 7h6"/></svg>',
      onclick: async () => {
        if (btn.disabled) return;
        // 与配置源码弹窗的诊断一致：点击后先显示「正在诊断…」Toast；
        // 圆形图标钮本身再靠禁用态（变淡+不可点）表示进行中。
        btn.disabled = true;
        uiToast('正在诊断…', 1600);
        try {
          const r = await cmdline(cmd);
          const text = ((r && r.stdout) || '') + ((r && r.stderr) ? '\n[stderr]\n' + r.stderr : '');
          const pre = h('pre', {
            class: 'logbox', style: 'max-height:52vh;white-space:pre-wrap;word-break:break-all;font-size:11.5px',
            text: text.trim() || '（无输出）',
          });
          // 复制即收起：这一步已经把内容带走，再留一个「知道了」纯属多余点击。
          // 复制失败时不收起——用户还得靠手动长按选择文本。
          const copyBtn = h('button', { class: 'btn block pri', text: '复制诊断结果', style: 'margin-top:10px' });
          copyBtn.onclick = async () => {
            try {
              await copyText(pre.textContent);
              uiToast('诊断结果已复制');
              closeSheet();
            } catch (e) {
              uiToast('复制失败，请长按选择文本');
            }
          };
          openSheet(sheetTitle, pre, copyBtn);
        } finally {
          btn.disabled = false;
        }
      },
    });
    return btn;
  };
  const tpDiagBtn = makeDiagBtn('诊断 Tproxy', 'tproxy-diag', 'Tproxy 诊断');
  const hsDiagBtn = makeDiagBtn('诊断 TUN 热点', 'tun-hotspot-diag', 'TUN 热点诊断');
  // IPv6 诊断：说清「代理侧 v6 现状 / 配置里与内核在用的 ipv6 / 内核自报的 TUN 是否
  // 真的起来了 / 回退记录」。碰到「开了系统 IPv6 代理就不接管」先看这张纸。
  const v6DiagBtn = makeDiagBtn('诊断 IPv6', 'ipv6-status', 'IPv6 诊断');
  let busy = false;
  let tpBusy = false;
  let tpQuiet = false;   // Tproxy 开启的重启静默窗是否已压（收尾用 Math.min 收回）
  let sheetClose = null;
  // 状态文案为什么会慢一拍（排查结论）：
  //  · Tproxy 开关：命令返回、提示「已开启」之后，还要 loadConfig + 整页 status（慢设备秒级）
  //    跑完，tpBusy 才放开、文案才改——所以会看到提示已出、下面仍写「正在应用…」。
  //  · 热点开关：靠 300ms 后读一次完整 status，撞上后台对账尚未落盘就停在旧文案。
  // 改为：命令一返回就用后端 mod-state（只读设置/状态文件，很轻）直接改文案，
  // 不等配置重载和完整 status；之后用它做短轮询直到到位。完整 status 带回的旧值不再改写文案。
  let modPollTimer = null;
  let modPolling = false;
  const modSheetAlive = () => !(sheetClose && !sheetClose.isCurrent());
  const refreshModState = async (force = false) => {
    if (DEMO) return;
    if (modPolling && !force) return;
    modPolling = true;
    try {
      const r = await cmdline('mod-state');
      const j = parseJsonLoose(r && r.stdout);
      if (!j || !modSheetAlive()) return;
      if (!state.status) state.status = {};
      for (const k of ['tun_hotspot', 'tproxy_state', 'hotspot_proxy', 'tproxy']) {
        if (j[k] != null && (force || !(k === 'tproxy' && tpBusy))) state.status[k] = j[k];
      }
      hsStatus.textContent = tunHsStatusText();
      if (force || !tpBusy) {
        tpStatus.textContent = tproxyStatusText();
        if (tpSwInput && (force || !tpBusy)) tpSwInput.checked = state.status.tproxy === 'true';
      }
    } catch (e) { /* 轻量刷新失败不影响开关，下一拍再取 */ }
    finally { modPolling = false; }
  };
  const stopModPoll = () => { if (modPollTimer) { clearTimeout(modPollTimer); modPollTimer = null; } };
  const startModPoll = (intervalMs = 1500) => {
    stopModPoll();
    const step = async () => {
      if (!modSheetAlive()) { modPollTimer = null; return; }
      await refreshModState();
      if (!modSheetAlive()) { modPollTimer = null; return; }
      modPollTimer = setTimeout(step, intervalMs);
    };
    step();
  };
  let tpSwInput = null;
  let tpPollTimer = null;
  const stopTpPoll = () => { if (tpPollTimer) { clearTimeout(tpPollTimer); tpPollTimer = null; } };
  // Tproxy 状态存在两种「读一次拿不到真值」的窗口：开启时后端先同步重启内核，
  // 之后规则由后台对账逐步安装（端口就绪 + iptables 装好可能要几百毫秒到几秒）；
  // 而 status 走 6 秒 TTL 的热缓存，改完开关后的旧值也可能被顶上几秒。之前 300ms
  // 后只补读一次，撞进这两个窗口里文案就停在 standby/pending 或旧状态，弹层此后
  // 再无人刷新 —— 只能取消重开。改为一小段轮询：读到目标终态才收手（弹层被换/
  // 关闭即停，最多约 14 秒，覆盖后端 12×0.5s 的对账重试 + 热缓存 TTL 余量）。
  // 判据见 tproxyReached()（主页「接管方式」共用同一套）
  const pollTpStatus = (want, deadline) => {
    stopTpPoll();
    const step = async () => {
      if (sheetClose && !sheetClose.isCurrent()) { finishSettingsTproxyModePending(); return; }   // 弹层已换/已关：停
      try { await refreshModState(); } catch (e) { /* 状态刷新失败不影响开关 */ }
      if (sheetClose && !sheetClose.isCurrent()) { finishSettingsTproxyModePending(); return; }   // 往返期间被关/被换：停
      if (!tpBusy && tpSwInput) tpSwInput.checked = !!(state.status && state.status.tproxy === 'true');
      if (!tpBusy) tpStatus.textContent = tproxyStatusText();
      if (tproxyReached(want) || Date.now() >= deadline) { tpPollTimer = null; finishSettingsTproxyModePending(); return; }
      tpPollTimer = setTimeout(step, 900);
    };
    tpPollTimer = setTimeout(step, 350);
  };
  sheetClose = openSheet('模块设置',
    // 开机自启：从主页状态卡挪过来——它是「装完就定一次」的模块级选项，
    // 跟热点共享代理同属模块行为，放一起；状态卡只留运行态与总开关。
    h('div', { class: 'f-row', style: 'margin-top:6px' },
      h('div', { class: 'f-label' }, '开机自启', h('div', { class: 'f-desc', text: '系统启动完成后自动运行内核（关闭后每次开机需手动开启总开关）' })),
      h('div', { class: 'f-ctl' }, switchCtl(asOn, async (v) => {
        // 先提示，避免等待执行桥回包后才有反馈；写入仍按原流程确认。
        uiToast(v ? '正在开启开机自启…' : '正在关闭开机自启…', 1200);
        await cmdline(`set autostart ${v}`);
        // 同步本地状态：主页状态签名含 autostart，避免下次轮询把开关弹回旧值
        if (state.status) state.status.autostart = v ? 'true' : 'false';
        uiToast(v ? '开机自启已开启' : '开机自启已关闭');
      }))),
    h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, 'TUN 热点共享代理', h('div', { class: 'f-desc', text: 'TUN 模式下让热点 / USB 共享客户端的流量一并走内核代理；关闭后共享客户端直连上网，不经过内核（本机代理不受影响）' }), hsStatus),
      h('div', { class: 'f-ctl' }, hsDiagBtn, switchCtl(hsOn, async v => {
        if (busy) return;
        busy = true;
        // 先反馈，热点规则对账已在后端后台执行；不等待 900ms 才刷新。
        uiToast(v ? '正在开启 TUN 热点共享代理…' : '正在关闭 TUN 热点共享代理…', 1400);
        try {
          await cmdline(`set hotspot_proxy ${v}`);
          uiToast(v ? '✅ TUN 热点共享代理已开启' : 'TUN 热点共享代理已关闭，共享客户端直连');
          // 仅短暂延后补一次最终状态，不阻塞点击反馈。
          refreshModState(true);
          setTimeout(() => { refreshModState(true); }, 400);
        } finally { busy = false; }
      }))),
    // Tproxy 代理：开启→识别端口+关 TUN+装 TPROXY 规则；关闭→拆规则+还原 TUN 配置
    h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, 'Tproxy 代理', h('div', { class: 'f-desc', text: '开启后接管系统流量：自动识别 tproxy-port 并关闭配置里的 TUN / eBPF，安装 TPROXY 规则（代理运行中会自动重启以生效）；关闭则拆除规则、还原被改动的 TUN 配置。应用黑白名单复用 TUN 页的「仅代理以下应用」／「排除以下应用」' }), tpStatus),
      h('div', { class: 'f-ctl' }, tpDiagBtn, (() => {
        let sw;
        sw = switchCtl(tpOn, async (v) => {
          if (v) {
            if (tpBusy || proxyModeBusy) { sw.querySelector('input').checked = false; return; }
            // Use the exact same save -> restart-json tproxy path as the homepage pill;
            // this avoids maintaining a second, subtly different Tproxy enable workflow.
            const applied = await switchDashboardProxyMode('tproxy');
            sw.querySelector('input').checked = !!applied;
            if (applied) await refreshModState(true);
            return;
          }
          if (tpBusy || proxyModeBusy) { sw.querySelector('input').checked = true; return; }
          tpBusy = true;
          proxyModeBusy = true;
          proxyModeTarget = v ? 'tproxy' : '无';
          settingsTproxyModePending = true;
          paintDashboardProxyModeSelection();
          const wasDirty = state.dirty;
          // 开启会重启内核：提示等「新核确认、时长归零」那一帧再弹（见 armUpToast）。
          const tpWasRunning = !!(state.status && state.status.running);
          if (state.status) state.status.tproxy = v ? 'true' : 'false';
          tpStatus.textContent = v ? '当前状态：正在应用 Tproxy 规则并重启内核…' : '当前状态：正在关闭 Tproxy 规则…';
          uiToast(v ? '正在开启 Tproxy…' : '正在关闭 Tproxy…', 1600);
          beginOpToast();
          let tpOk = false;   // 命令成功才允许把待弹提示留给起表那一帧
          try {
            // ★即时反馈（开启）：Tproxy 开启会重启内核——运行时长不在按下瞬间归零起表
            //  （旧值定格，新核确认活时才从 00:00 起表），pid/资源徽标由 quickResPaint 在
            //  新内核一活就补上（关闭不重启内核，时长连续，不动）。权威状态随后照常校正。
            if (v) {
              const dEl = document.getElementById('page-dashboard');
              const tPrevPid = String(state.status?.pid || '');
              if (state.status) {
                // 同系统 IPv6 开关：tproxy-set true 会重启内核，空窗期 running=0 的回包
                // 必须压住（restartUiInFlight）；运行时长同样不在按下瞬间归零/停表——
                // 锚不动＝旧值连续计时，新核确认活时按 pid 变化归零一次、从 00:00 起表。
                restartQuietUntil = Date.now() + 20000;
                tpQuiet = true;
                state.status.pid = '';
                if (current === 'page-dashboard' && dEl) renderDashboardKeepingScroll(dEl);
              }
              armUpToast('✅ Tproxy 已开启');
              if (!DEMO && dEl) quickResPaint(dEl, { oldPid: tPrevPid, stillActive: () => tpBusy, reanchor: true, onReady: () => flushPendingUpToast() }).catch(() => {});
            }
            // 关闭时先还原配置但暂不重启，等用户选择 TUN/eBPF 后由保存流程统一重启。
            const r = await cmdline(v ? 'tproxy-set true' : 'tproxy-set false defer');
            const out = ((r && r.stdout) || '').trim();
            const ok = !!r && r.errno === 0 && !/(^|\n)ERR/.test(out);
            tpOk = ok;
            if (ok) {
              if (state.status) state.status.tproxy = v ? 'true' : 'false';
              refreshModState(true);   // 命令一返回就刷新文案，不等下面的配置重载和完整 status
              // 开启且内核在跑＝会重启：提示交给起表那一帧弹；关闭不重启，立刻弹。
              if (v && tpWasRunning) armUpToast('✅ Tproxy 已开启');
              else { dropPendingUpToast(); toastDoneFallback(v ? '✅ Tproxy 已开启' : '✅ 已还原默认状态'); }
              // 后端改过 config.yaml（TUN 开关/监听器注释）：重载草稿，
              // 避免旧草稿在下次保存时把手术结果覆盖回去
              let reloaded = false;
              try { await loadConfig(); rerenderCurrent(); reloaded = true; } catch (e) { /* 重载失败不影响开关 */ }
              if (wasDirty) uiToast('⚠️ 配置已由模块修改并重新载入，先前未保存的编辑已丢弃', 4200);
              // TProxy 关闭后不再静默恢复 TUN；让用户明确选择 TUN 或 eBPF，避免两种
              // 透明接管方式同时生效。选择结果作为普通配置草稿等待顶部保存。
              if (!v && reloaded) showTransparentModePicker();
            } else {
              if (state.status) state.status.tproxy = (!v) ? 'true' : 'false';
              sw.querySelector('input').checked = !v;   // 回弹开关显示
              dropPendingUpToast();
              uiToast('⚠️ ' + (out || (r && r.stderr) || '操作失败'), 5000);
            }
            try { await refreshStatus(); } catch (e) { /* 状态刷新失败不影响开关 */ }
            await refreshModState(true);   // 完整 status 可能是旧值：文案以轻量状态为准
            // 规则安装由后台对账完成、且 status 走热缓存：单次补读会撞进中间态窗口，
            // 改为轮询直到读到目标终态（on/holding 或 off），弹层关闭/被换即停。
            if (ok) pollTpStatus(v, Date.now() + 14000);
          } finally {
            tpBusy = false;
            if (!tpOk) finishSettingsTproxyModePending();
            else paintDashboardProxyModeSelection();
            if (!tpOk) dropPendingUpToast();   // 失败/异常：不留待弹提示
            // 同系统 IPv6：把 20s 长窗收回成 2.5s 补读短窗（Math.min 不挤掉别处的静默窗）
            if (tpQuiet) { restartQuietUntil = Math.min(restartQuietUntil, Date.now() + 2500); tpQuiet = false; }
            refreshModState(true);
          }
        });
        tpSwInput = sw.querySelector('input');
        return sw;
      })())),
    // 系统 IPv6：总开关——sysctl 级开关（disable_ipv6）之外，切换时同步配置里的
    // IPv6 相关开关（顶层 ipv6 / dns.ipv6 / eBPF 入站 local·shared.ipv6）并重启服务，
    // 手术与重启都由后端 set system_ipv6 一次完成（见 cfg_ipv6_set_all）。
    h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, '系统 IPv6', h('div', { class: 'f-desc' }, v6DescMain), apnStatus,
        // 本机内核在 IPv6 下起不来 TUN/eBPF 时后端会自动回退成仅 IPv4 代理（见
        // scripts/mihomo.sh 的 ipv6_proxy_guard）。这行必须在界面上说清楚，
        // 否则用户只会看到「系统 IPv6 开着但代理不走 v6」，以为坏了。
        h('div', { class: STATUS_LINE_CLASS, style: APN_LINE_STYLE, hidden: st.ipv6_proxy !== 'fallback',
          text: '代理侧：本机内核无法在 IPv6 下接管，已回退为仅 IPv4 代理（系统 IPv6 与 IMS 不受影响）' })),
      h('div', { class: 'f-ctl' }, v6DiagBtn, (() => {
        let sw;
        sw = switchCtl(v6On, async (v) => {
          if (busy) { sw.querySelector('input').checked = !v; return; }
          busy = true;
          // 作废切换前在途的读取，避免旧响应覆盖切换后的状态。
          apnStatusReadSeq++;
          const toggleReadSeq = apnStatusReadSeq;
          apnStatus.textContent = '首选 APN：系统 IPv6 切换中，状态尚未确认…';
          const apnToggleToken = 'v6' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          let apnRefreshStarted = false;
          let stopApnStagePoll = false;
          const startFreshApnRefresh = () => {
            if (apnRefreshStarted) return;
            apnRefreshStarted = true;
            if (!sheetClose || !sheetClose.isCurrent()) return;
            apnStatus.textContent = '首选 APN：正在重新读取…';
            void refreshApnStatus({
              fresh: true, tries: v ? 1 : 4, gap: 1800, acceptFirst: !!v,
              expect: !v ? (t => /首选 APN「/.test(t) && !/IPv6/i.test(t)) : null,
            });
          };
          const wasDirty = state.dirty;
          // 说明文字与开关同帧换成目标状态：切完还挂着旧状态的文案，就是在骗人。
          v6DescMain.textContent = v6DescText(v);
          uiToast(v ? '正在启用系统 IPv6：同步配置并重启服务…' : '正在关闭系统 IPv6：同步配置并重启服务…', 3000);
          beginOpToast();
          // 切换会重启内核（含 eBPF 入站重建）：运行时长不在按下瞬间归零起表（核心
          // 还没起来就开始计时＝提前计时）——旧值定格，新核确认活时才从 00:00 起表；
          // pid/资源徽标由 quickResPaint 在新内核一活就补上；服务未运行不重启、也不动时长。
          const dEl = document.getElementById('page-dashboard');
          const v6PrevPid = String(state.status?.pid || '');
          let v6Quiet = false;
          if (state.status && state.status.running) {
            // 重启在途守卫：set 里含 restart_core，「旧核已停、新核未起」的空窗期里
            // 心跳/res 会采到 running=0。不压住 restartUiInFlight() 的话，syncUpStart /
            // applyRunningFromRes 的空窗清理会把计时锚拆掉。
            restartQuietUntil = Date.now() + 20000;
            v6Quiet = true;
            // 运行时长不在按下瞬间归零、也不停表：锚不动＝旧值继续连续计时（含整个
            // 重启空窗）；新核确认活/权威 status 到手时由 anchorFresh / syncUpStart
            // 按 pid 变化归零一次、从 00:00 起表（锚定真实启动时刻）。
            state.status.pid = '';
            if (current === 'page-dashboard' && dEl) renderDashboardKeepingScroll(dEl);
            armUpToast(v ? '✅ 系统 IPv6 已启用' : '✅ 系统 IPv6 已禁用');
            if (!DEMO && dEl) quickResPaint(dEl, {
              oldPid: v6PrevPid, stillActive: () => busy, reanchor: true,
              onReady: () => flushPendingUpToast(),
            }).catch(() => {});
          }
          try {
            const setPromise = cmdline(`set system_ipv6 ${v} ${apnToggleToken}`);
            // 后端在 APN provider 写入/还原一结束就落 apn-ready 阶段；并行轮询它，
            // 让 APN 状态刷新在服务重启完成 / IPv6 toast 出现之前启动。
            void (async () => {
              const deadline = Date.now() + 90000;
              while (!stopApnStagePoll && Date.now() < deadline) {
                if (!sheetClose || !sheetClose.isCurrent()) return;
                try {
                  const sr = await cmdline(`ipv6-toggle-status ${apnToggleToken}`, { timeout: 4000 });
                  if (stopApnStagePoll) return;
                  if (((sr && sr.stdout) || '').trim() === 'apn-ready') {
                    if (apnStatusReadSeq === toggleReadSeq) startFreshApnRefresh();
                    return;
                  }
                } catch (e) { /* 读进度失败后继续等，不影响开关 */ }
                await new Promise(res => setTimeout(res, 350));
              }
            })();
            const r = await setPromise;
            // 即使进度轮询未赶上，也在处理 toast / 配置回读之前立刻启动 APN 查询。
            if (!apnRefreshStarted) startFreshApnRefresh();
            const out = ((r && r.stdout) || '').trim();
            const ok = !!r && r.errno === 0 && !/(^|\n)ERR/.test(out);
            if (state.status) state.status.system_ipv6 = v ? 'true' : 'false';
            if (ok) {
              // 只有配置真被改动（或因运行快照不一致而确实重启）才重载草稿；
              // 配置零改动且无需重启时，跳过一趟 shell/文件读取往返。
              const configUnchanged = (/配置里的 IPv6 相关开关已同步（0 项）|配置文件未改动/.test(out)
                && !/服务已重启/.test(out));
              if (!configUnchanged) {
                try { await loadConfig(); rerenderCurrent(); } catch (e) { /* 重载失败不影响开关 */ }
                if (wasDirty) uiToast('⚠️ 配置已由模块修改并重新载入，先前未保存的编辑已丢弃', 4200);
              }
              // 本机内核在 IPv6 下起不来时后端只开系统协议栈、不改配置并回 WARN，
              // toast 必须照实说，不能继续报「配置已同步」
              const skipped = /代理维持仅 IPv4/.test(out);
              const serviceRestarted = /服务已重启/.test(out);
              const tail = skipped
                ? '，本机无法在 IPv6 下接管流量，代理维持仅 IPv4' + (serviceRestarted ? '，服务已重启'
                  : /服务未运行/.test(out) ? '，服务未运行，下次启动生效' : '，服务无需重启')
                : serviceRestarted ? '，配置已同步，服务已重启'
                  : /服务无需重启/.test(out) ? '，运行配置无变化，无需重启服务'
                    : /服务未运行/.test(out) ? '，配置已同步（服务未运行，下次启动生效）' : '，配置已同步';
              // 服务确实重启了＝提示等新核起表那一帧；没重启（服务未运行等）就立刻弹。
              const v6Msg = (v ? '✅ 系统 IPv6 已启用' : '✅ 系统 IPv6 已禁用') + tail;
              if (/服务已重启/.test(out)) armUpToast(v6Msg);
              else { dropPendingUpToast(); toastDoneFallback(v6Msg, 3200); }
            } else {
              v6DescMain.textContent = v6DescText(!v);   // 没成功：说明文字退回原状态
              dropPendingUpToast();
              uiToast('⚠️ ' + (out || (r && r.stderr) || '操作失败'), 5000);
            }
            refreshStatus(false, true).catch(() => { /* 补读失败不影响开关 */ });
          } finally {
            busy = false;
            // 收尾只留 2.5s 补读短窗。Math.min：把本次 20s 长窗收回，避免一直挂着盖住
            // 之后真实的「已停止」显示；也不挤掉别处刚按下的更长静默窗。
            if (v6Quiet) restartQuietUntil = Math.min(restartQuietUntil, Date.now() + 2500);
            // 进度轮询若未赶上 APN 更新（或命令异常结束），用命令返回后的新鲜查询兜底。
            stopApnStagePoll = true;
            if (!apnRefreshStarted) startFreshApnRefresh();
          }
        });
        return sw;
      })())),
  );
  // 底部「取消」：本弹层各开关均为即时生效，取消＝关闭弹层（与点遮罩/下滑关闭等效），
  // 给习惯按钮收尾的用户一个明确出口。走 setSheetFooter 而非内容区按钮：单按钮
  // 动作行不会被 takeActionRow 自动上提（它只识别 2~3 个按钮的行）。
  setSheetFooter(h('button', {
    class: 'btn block', text: '取消',
    onclick: () => { if (sheetClose) sheetClose(); },
  }));
  // 打开弹层时异步刷一次最新状态，确保 Tproxy 与热点对账状态实时呈现
  startModPoll();   // 立即取一次轻量状态（不等完整 status），之后每 1.5 秒一次，关闭即停
  void refreshApnStatus();   // 首选 APN 协议/漫游：打开弹层取一次（content 要拉 JVM，不进轮询）
  refreshStatus().then(async () => {
    if (sheetClose && sheetClose.isCurrent()) await refreshModState();   // status 带回的可能是旧值，文案以轻量状态为准
  }).catch(() => {});
};

// ================= 状态 =================
window.shellCmd = async (cmd) => cmdline(cmd);

let statusTimer = null;
let lastStatusSig = '';
// 运行时长：设备侧同时给出「采样时刻的 epoch 秒」与「已运行秒数」，两者相减即
// 内核启动的绝对时刻。前端只用这个绝对起点 + 本地时钟显示，不再把设备采样值与
// 本地收包时刻配对，因此命令耗时、回包乱序、命令排队都不会让秒数忽快忽慢。
let upStartMs = null;   // 内核启动时刻（本地时钟毫秒）
let upPid = null;       // 该起点对应的 pid，用于识别内核重启
let upStartPinnedUntil = 0;   // 起表钉锚有效期（15s，anchorFresh 起表时刷新）：窗口内权威漂移校正让路，保证 00:00 起表后连续计数
let restartQuietUntil = 0;    // 重启结束后短暂压住空窗 running=0，避免闪「已停止」
let statusEpoch = 0;          // 每次 cue 重启 +1，作废重启前已发出的 status/res
let opTargetRunning = null;   // 启停命令在途的乐观目标（1/0）：非权威回包与目标矛盾一律不收，防状态卡片横跳
// 通过 API 切换的模式是「运行时」状态，不会写进 config.yaml；
// status 里的 mode 默认来自配置文件，若后端回读 API 失败就会把高亮拽回配置值。
// 这里记住本次切换（绑定 pid），直到状态回读确认、或内核重启（pid 变化）才清除。
let modeOverride = null;
let modeBusy = false;
let proxyModeBusy = false;
let proxyModeTarget = null; // UI-only in-flight target; cleared on completion/failure, never a runtime claim.
let settingsTproxyModePending = false;
let svcBusy = false;   // 总开关启停在途：防连击（乐观渲染后用户可能以为没生效再点）

// ============================================================
// 主页新增数据源：出口 IP / 实时网速
// ------------------------------------------------------------
// 两块新卡片（示范站的「出口 IP」「实时流量」）都要真实数据：
//   · 出口 IP  ← 浏览器直连 IPIP / ip.sb（国内/国外，切换节点后刷新）
//   · 实时网速 ← mihomo.sh net-speed（/proc/net/dev 差分，量的是设备实际吞吐）
// 两者都是「轻量读数」，与 res（CPU/内存）同一口径：单飞、作废旧 epoch、不整页重绘，
// 只定点写文本。缓存放在模块级，整页重绘后能立刻画出旧值，不闪空态。
// ============================================================

let lastEgress = null; // { domestic: {ip, isp, region}, foreign: {ip, isp, region} }
let egressHideIp = !!loadState('dashboard-egress-hide-ip', false);
let egressRequestGeneration = 0;
let egressRefreshQueued = false;
let egressInitialRefreshTriggered = false;
let egressRefreshTriggerTimer = 0;
function displayEgressIp(ip) { return egressHideIp && ip ? String(ip).replace(/[0-9a-f]/gi, '*') : (ip || '检测失败'); }
function formatEgressDetail(info) {
  const place = [info && info.region, info && info.isp].filter(Boolean).join(' ');
  return `${place || '—'}${info && info.ip ? ` (${displayEgressIp(info.ip)})` : ''}`;
}
function syncEgressHideButton() {
  const button = document.querySelector('#page-dashboard .egress-hide-ip');
  if (!button) return;
  button.setAttribute('aria-pressed', String(egressHideIp));
  button.setAttribute('aria-label', egressHideIp ? '显示 IP' : '隐藏 IP');
  button.title = egressHideIp ? '显示 IP' : '隐藏 IP';
  button.dataset.hiddenIp = egressHideIp ? 'true' : 'false';
  button.innerHTML = egressHideIp
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/><path d="M3 3 21 21"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
}
function clickDashboardEgressRefreshButton() {
  if (DEMO) return;
  const button = document.querySelector('#page-dashboard .egress-action.rf');
  if (!button || button.disabled) { egressRefreshQueued = true; return; }
  egressRefreshQueued = false;
  clearTimeout(egressRefreshTriggerTimer);
  egressRefreshTriggerTimer = setTimeout(() => {
    egressRefreshTriggerTimer = 0;
    const currentButton = document.querySelector('#page-dashboard .egress-action.rf');
    if (!currentButton || currentButton.disabled) { egressRefreshQueued = true; return; }
    currentButton.click();
  }, 1000);
}
window.addEventListener('mihomo-proxy-node-changed', clickDashboardEgressRefreshButton);

async function fetchEgressJsonViaDevice(url, timeoutMs) {
  const quotedUrl = shq(url);
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const command = `U=${quotedUrl}; T=${seconds}; `
    + `if command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 3 --max-time "$T" "$U" 2>/dev/null && exit 0; fi; `
    + `if command -v busybox >/dev/null 2>&1; then busybox wget -q -T "$T" -O - "$U" 2>/dev/null && exit 0; fi; `
    + `if command -v toybox >/dev/null 2>&1; then toybox wget -q -T "$T" -O - "$U" 2>/dev/null && exit 0; fi; `
    + `if command -v wget >/dev/null 2>&1; then wget -q --timeout="$T" -O - "$U" 2>/dev/null && exit 0; fi; `
    + `echo '设备端 HTTP 请求失败或没有可用 curl/wget' >&2; exit 1`;
  const result = await shell(command, { timeout: timeoutMs + 1500 });
  if (!result || Number(result.errno) !== 0 || !String(result.stdout || '').trim()) {
    throw new Error(String(result?.stderr || '设备端请求失败').trim());
  }
  try { return JSON.parse(result.stdout); }
  catch (e) { throw new Error('设备端返回了无效 JSON'); }
}

async function fetchEgressJson(url, timeoutMs = 10000) {
  // When Mihomo is stopped the WebView can remain pinned to the torn-down TUN route.
  // Use the device shell's normal network stack instead of waiting for browser fetch timeout.
  if (state.status && !Number(state.status.running)) return fetchEgressJsonViaDevice(url, timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return await response.json();
  } finally { clearTimeout(timer); }
}

// 国内 / 国外出口均在浏览器直连检测接口：与 Zashboard 网络信息页一致，
// 避免国外出口再经设备命令桥和多级探测回退，减少首屏等待。
async function readForeignEgress() {
  const j = await fetchEgressJson('https://api.ip.sb/geoip');
  if (!j || typeof j.ip !== 'string' || !j.ip.trim()) throw new Error('ip.sb 数据无效');
  const region = [j.country, j.region, j.city, j.organization || j.asn_organization].filter(Boolean).join(' ');
  return { ip: j.ip.trim(), region, isp: '' };
}
async function readEgressPair(onResult) {
  if (DEMO) return null;
  const readOne = async (key, request) => {
    let result;
    try { result = await request; }
    catch (e) { result = { error: String(e?.message || e) }; }
    // Publish each country as soon as its own endpoint responds. Do not make a
    // fast domestic response wait for a slow foreign geo-IP endpoint (or vice versa).
    if (onResult) onResult(key, result);
    return result;
  };
  const [domestic, foreign] = await Promise.all([
    readOne('domestic', fetchEgressJson('https://myip.ipip.net/json').then(j => {
      if (j.ret !== 'ok' || !j.data?.ip) throw new Error('ipip.net 数据无效');
      const location = (j.data.location || []).filter(Boolean);
      return { ip: String(j.data.ip), region: location.slice(0, -1).join(' '), isp: location.at(-1) || '' };
    })),
    readOne('foreign', readForeignEgress()),
  ]);
  return { domestic, foreign };
}

function paintDashboardEgress(pair) {
  const card = document.querySelector('#page-dashboard .egress-ip-card');
  if (!card) return;
  for (const key of ['domestic', 'foreign']) {
    const row = card.querySelector(`[data-egress="${key}"]`);
    if (!row) continue;
    const info = pair && pair[key];
    if (!info) continue; // a slower parallel source has not completed yet
    const detail = row.querySelector('.egress-detail');
    detail.querySelector('.marquee-text').textContent = formatEgressDetail(info);
    detail.classList.toggle('pending', !(info && (info.ip || info.region || info.isp)));
    observeMarqueeText(detail);
  }
}

async function refreshDashboardEgress(force = false) {
  if (DEMO) return false;
  const card = document.querySelector('#page-dashboard .egress-ip-card');
  if (!card) return false;
  const generation = ++egressRequestGeneration;
  // Keep the last successful values visible during refresh (stale-while-revalidate).
  // On first load the card already contains its pending placeholders.
  const pair = await readEgressPair((key, result) => {
    if (generation !== egressRequestGeneration) return;
    lastEgress = { ...(lastEgress || {}), [key]: result };
    paintDashboardEgress(lastEgress);
  });
  if (generation !== egressRequestGeneration) return false;
  if (!pair) { paintDashboardEgress(lastEgress); return false; }
  lastEgress = { ...(lastEgress || {}), ...pair };
  // 请求期间卡片可能因状态更新被重建；paint 函数始终重新查询当前卡片。
  paintDashboardEgress(lastEgress);
  return !!(pair.domestic?.ip || pair.foreign?.ip);
}

// 网速采样：最近 24 点（约 48 秒窗口）留给 sparkline。0 = 还没有基线。
const netSamples = [];
let lastNet = null;             // { rx_bps, tx_bps, rx_total, tx_total, at }
let netBusy = false;
let netFails = 0;
let netNextAt = 0;      // 退避到期时刻：失败越多次隔得越久，但不会永久停摆
let netEverReady = false; // 是否至少拿到过一次有效基线（决定能不能显示数字）
let netBaseline = null;    // { ms, rx, tx }：上一次采样，随 net-speed 参数回传给脚本
let netTimer = null;
let trafficUnsubscribe = null;
let trafficStreamConnected = false;
let trafficLastMessageAt = 0;
let trafficPaintTimer = 0;
let trafficLastPaintAt = 0;
const TRAFFIC_PAINT_MIN_MS = 500;
const TRAFFIC_STREAM_HOLD_MS = 3000;

function scheduleTrafficCardPaint() {
  const delay = Math.max(0, TRAFFIC_PAINT_MIN_MS - (Date.now() - trafficLastPaintAt));
  if (delay === 0) {
    trafficLastPaintAt = Date.now();
    paintTrafficCard(trafficRefs);
    return;
  }
  if (!trafficPaintTimer) trafficPaintTimer = setTimeout(() => {
    trafficPaintTimer = 0;
    trafficLastPaintAt = Date.now();
    paintTrafficCard(trafficRefs);
  }, delay);
}

// 把 bps 格式化成「数字 + 单位」（B/s / KB/s / MB/s）——示范站用 MB/s，这里按量级自动切。
function fmtBps(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1024 * 1024) return { num: (v / 1024 / 1024).toFixed(2), unit: 'MB/s' };
  if (v >= 1024) return { num: (v / 1024).toFixed(1), unit: 'KB/s' };
  return { num: v.toFixed(0), unit: 'B/s' };
}

// 累计字节 → 人类可读（GB / MB / KB）
function fmtBytes(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
  return v.toFixed(0) + ' B';
}

// 把流量卡的元素填上最新读数（传 null 表示「保持当前 DOM 不动」，重绘后首帧用）
function paintTrafficCard(refs) {
  if (!refs || !refs.dnEl || !refs.dnEl.isConnected) return;
  const n = lastNet;
  // 一次基线都没拿到 ≠ 网速是 0。早先直接把 0 写上去，真机上（脚本不可用 /
  // /proc/net/dev 读不到）那张卡会理直气壮地显示「0 B/s」，用户无从知道是
  // 「真的没流量」还是「根本没采到」。没数据时显示「—」，与同卡三枚 tag 的
  // 口径一致（连接数取不到也是「—」）。
  // 单位是紧随其后的文本节点，占位时一并清空，否则会显示「— B/s」。
  const setUnit = (el, u) => {
    if (el && el.nextSibling && el.nextSibling.nodeType === 3
      && el.nextSibling.nodeValue !== u) el.nextSibling.nodeValue = u;
  };
  if (!n || !netEverReady) {
    if (refs.dnEl.textContent !== '—') refs.dnEl.textContent = '—';
    if (refs.upEl.textContent !== '—') refs.upEl.textContent = '—';
    setUnit(refs.dnEl, ''); setUnit(refs.upEl, '');
    if (n) {
      if (refs.tagTotal) refs.tagTotal.textContent = '累计 ' + fmtBytes(n.rx_total + n.tx_total);
      if (refs.tagDown) refs.tagDown.textContent = '下载 ' + fmtBytes(n.rx_total);
      if (refs.tagUp) refs.tagUp.textContent = '上传 ' + fmtBytes(n.tx_total);
      if (refs.tagConns) refs.tagConns.textContent = '连接 ' + (n.conns == null ? '—' : n.conns);
    }
    return;
  }
  if (n) {
    const dn = fmtBps(n.rx_bps), up = fmtBps(n.tx_bps);
    // 数字与单位分两个文本节点：只改数字，单位跟着量级切（B/s → KB/s → MB/s）
    refs.dnEl.textContent = dn.num;
    refs.upEl.textContent = up.num;
    setUnit(refs.dnEl, dn.unit); setUnit(refs.upEl, up.unit);
    if (refs.tagTotal) refs.tagTotal.textContent = '累计 ' + fmtBytes(n.rx_total + n.tx_total);
    if (refs.tagDown) refs.tagDown.textContent = '下载 ' + fmtBytes(n.rx_total);
    if (refs.tagUp) refs.tagUp.textContent = '上传 ' + fmtBytes(n.tx_total);
    if (refs.tagConns) refs.tagConns.textContent = '连接 ' + (n.conns == null ? '—' : n.conns);
  }
  // sparkline：rx 序列 → 面积 + 折线。采样点不足时只画已有点，不会画出假波形。
  if (refs.svg) {
    const pts = netSamples.slice(-24);
    const ln = refs.svg.querySelector('.spark-line');
    const ar = refs.svg.querySelector('.spark-area');
    if (ln && ar && pts.length >= 2) {
      const max = Math.max(1, ...pts);
      const xy = pts.map((v, i) => [ (i / (pts.length - 1)) * 100, 34 - (v / max) * 30 ]);
      const d = 'M' + xy.map(p => p[0].toFixed(2) + ',' + p[1].toFixed(2)).join(' L');
      ln.setAttribute('d', d);
      ar.setAttribute('d', d + ' L100,36 L0,36 Z');
    }
  }
}

// 当前页上的流量卡引用（每次重绘更新；null = 页面上没有这张卡）
let trafficRefs = null;

// 连接页内的一键复制（概览值、原始信息、卡片地址）：复制后给出 toast，失败时提示长按手动选择。
async function copyConnectionText(text, label) {
  const ok = await copyText(String(text));
  uiToast(ok ? `已复制${label}` : '复制失败，请长按手动选择', 2200);
}

// 主页实时流量卡连接数入口：展示控制器当前活动连接及路由详情。
async function openDashboardConnections() {
  const icon = path => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const tabs = h('div', { class: 'zconn-tabs' });
  const activeTab = h('button', { type: 'button', class: 'zconn-tab active', text: '活跃 0' });
  const allTab = h('button', { type: 'button', class: 'zconn-tab', text: '全部 ▾' });
  const tabMenu = h('div', { class: 'zconn-tab-menu', hidden: true },
    h('button', { type: 'button', text: '全部连接', onclick: () => { viewMode = 'all'; tabMenu.hidden = true; syncTabs(); renderRows(); } }),
    h('button', { type: 'button', text: '已关闭连接', onclick: () => { viewMode = 'closed'; tabMenu.hidden = true; syncTabs(); renderRows(); } }));
  tabs.append(activeTab, allTab, tabMenu);
  let viewMode = 'active';
  const syncTabs = () => {
    activeTab.classList.toggle('active', viewMode === 'active');
    allTab.classList.toggle('active', viewMode !== 'active');
    allTab.textContent = `${viewMode === 'closed' ? '已关闭' : '全部'} ▾`;
  };
  const sort = selectCtl([['host', '主机'], ['type', '类型'], ['rule', '规则'], ['chains', '代理链'], ['time', '连接时间'],
    ['downloadSpeed', '下载速度'], ['uploadSpeed', '上传速度'], ['download', '下载量'], ['upload', '上传量'],
    ['sourceIP', '源 IP'], ['inboundUser', '入站用户']], 'host', { title: '排序字段' });
  sort.classList.add('zconn-select');
  sort.setAttribute('aria-label', '排序字段');
  const savedConnectionSettings = loadState('dashboard-connection-settings', {});
  let descending = true, paused = false;
  let quickFilterEnabled = !!savedConnectionSettings.quickFilterEnabled;
  let searchAllFields = !!savedConnectionSettings.searchAllFields;
  let hideDetails = !!savedConnectionSettings.hideDetails;
  let groupBy = ['none', 'host', 'inbound', 'rule'].includes(savedConnectionSettings.groupBy) ? savedConnectionSettings.groupBy : 'none';
  let hideRegex = typeof savedConnectionSettings.hideRegex === 'string' ? savedConnectionSettings.hideRegex : '';
  let connections = [], closedConnections = [];
  let detailState = null;
  const connectionFlowHistory = new Map();
  const updateConnectionRates = latest => {
    const now = Date.now(), liveIds = new Set();
    latest.forEach(conn => {
      const id = String(conn.id), prev = connectionFlowHistory.get(id);
      const download = Math.max(0, Number(conn.download) || 0);
      const upload = Math.max(0, Number(conn.upload) || 0);
      const elapsed = prev ? (now - prev.at) / 1000 : 0;
      conn.downloadSpeed = prev && elapsed > 0
        ? Math.max(0, Math.round((download - prev.download) / elapsed)) : 0;
      conn.uploadSpeed = prev && elapsed > 0
        ? Math.max(0, Math.round((upload - prev.upload) / elapsed)) : 0;
      connectionFlowHistory.set(id, { download, upload, at: now });
      liveIds.add(id);
    });
    for (const id of connectionFlowHistory.keys()) if (!liveIds.has(id)) connectionFlowHistory.delete(id);
  };
  const saveConnectionSettings = () => saveState('dashboard-connection-settings', {
    quickFilterEnabled, searchAllFields, hideDetails, groupBy, hideRegex,
  });
  const collapsedGroups = new Set();
  const mkButton = (cls, label, path) => h('button', { type: 'button', class: `zconn-icon-btn ${cls || ''}`, title: label, 'aria-label': label, html: icon(path) });
  const sortDownPath = '<path d="M3 4.5h14.25M3 9h9.75M3 13.5h9.75m4.5-4.5v12m0 0-3.75-3.75M17.25 21 21 17.25"/>';
  const sortUpPath = '<path d="M3 4.5h14.25M3 9h9.75M3 13.5h5.25m5.25-.75L17.25 9m0 0L21 12.75M17.25 9v12"/>';
  const sortBtn = mkButton('no-highlight', '切换排序方向', descending ? sortDownPath : sortUpPath);
  const groupsBtn = mkButton('', '展开/收起全部分组', '<path d="m6 9 6 6 6-6"/>');
  const settingsBtn = mkButton('', '连接设置', '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="7" cy="18" r="2"/>');
  const linkPath = '<path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/>';
  const unlinkPath = `${linkPath}<path d="m3 3 18 18"/>`;
  const linkBtn = mkButton('link-toggle', '隐藏匹配连接', linkPath);
  linkBtn.innerHTML = icon(quickFilterEnabled ? unlinkPath : linkPath);
  linkBtn.title = quickFilterEnabled ? '显示匹配连接' : '隐藏匹配连接';
  linkBtn.setAttribute('aria-label', linkBtn.title);
  linkBtn.setAttribute('aria-pressed', String(quickFilterEnabled));
  const pauseBtn = mkButton('no-highlight', '暂停自动刷新', '<path d="M8 5v14M16 5v14"/>');
  const closeAllBtn = mkButton('danger no-highlight', '关闭全部连接', '<path d="m6 6 12 12M18 6 6 18"/>');
  groupsBtn.hidden = true;
  const controls1 = h('div', { class: 'zconn-control-row' }, sort, sortBtn, groupsBtn, settingsBtn, linkBtn, pauseBtn, closeAllBtn);
  const sourceFilter = selectCtl([['', '全部']], '', { title: '筛选来源 IP' });
  sourceFilter.classList.add('zconn-select', 'zconn-inbound');
  sourceFilter.setAttribute('aria-label', '筛选来源 IP');
  const search = h('input', { type: 'search', class: 'zconn-search', placeholder: '搜索 | Regex', 'aria-label': '搜索连接（支持正则）' });
  const clear = h('button', { type: 'button', class: 'zconn-clear', text: '×', title: '清除搜索' });
  // 搜索框左侧漏斗：搜索范围切换按钮（对齐 Zashboard ConnectionCtrl 的漏斗按钮）。点按在
  // 「仅搜索当前显示字段」与「搜索全部连接字段」之间切换，开启时漏斗变强调色并半填充、
  // 再点还原；切换即持久化并重渲染列表。旧实现这里只是 pointer-events:none 的装饰图标，
  // 真正的切换按钮从未挂进界面，手机上一直无法切换搜索范围。
  const scopeBtn = h('button', {
    type: 'button', class: 'zconn-scope-btn', html: icon('<path d="M3 4h18l-7 8v6l-4 2v-8z"/>'),
    title: searchAllFields ? '搜索全部连接字段' : '仅搜索当前显示字段',
    'aria-pressed': String(searchAllFields),
    onclick: () => {
      searchAllFields = !searchAllFields;
      saveConnectionSettings();
      scopeBtn.classList.toggle('on', searchAllFields);
      scopeBtn.title = searchAllFields ? '搜索全部连接字段' : '仅搜索当前显示字段';
      scopeBtn.setAttribute('aria-label', scopeBtn.title);
      scopeBtn.setAttribute('aria-pressed', String(searchAllFields));
      renderRows();
      uiToast(scopeBtn.title);
    },
  });
  scopeBtn.setAttribute('aria-label', scopeBtn.title);
  scopeBtn.classList.toggle('on', searchAllFields);
  const searchBox = h('div', { class: 'zconn-search-box' }, scopeBtn, search, clear);
  const controls = h('div', { class: 'zconn-controls' }, tabs, controls1, h('div', { class: 'zconn-control-row' }, sourceFilter, searchBox));
  const rows = h('div', { class: 'zconn-rows' }, note('正在读取活动连接…'));
  const body = h('div', { class: 'dashboard-connection-list zconn-list' }, controls, rows);
  body.classList.toggle('zconn-hide-details', hideDetails);
  const close = openSheet('活动连接', body);
  const title = document.querySelector('#sheetContent > h3');
  if (title) title.classList.add('dashboard-connections-title');
  let timer = 0, busy = false, connectionUnsubscribe = null, connectionLastStreamAt = 0;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = 0;
    if (connectionUnsubscribe) { connectionUnsubscribe(); connectionUnsubscribe = null; }
  };
  const closeTabMenuOutside = e => { if (!tabs.contains(e.target)) tabMenu.hidden = true; };
  const closeSheetNow = () => { stop(); detailState = null; document.removeEventListener('pointerdown', closeTabMenuOutside, true); close(); };
  setSheetFooter(h('button', { class: 'btn pri', style: 'flex:1', text: '关闭', onclick: closeSheetNow }));
  const connectionInboundLabel = metadata => {
    const candidates = [metadata?.inboundName, metadata?.inbound, metadata?.inboundUser, metadata?.inboundPort, metadata?.inboundType]
      .map(value => String(value ?? '').trim()).filter(value => value && value !== '0');
    if (candidates.length) return candidates[0];
    return '入站未知';
  };
  const renderRows = () => {
    const q = search.value.trim(); let re = null, hideRe = null;
    if (q) { try { re = new RegExp(q, 'i'); search.classList.remove('invalid'); } catch (_) { search.classList.add('invalid'); } }
    if (quickFilterEnabled && hideRegex.trim()) { try { hideRe = new RegExp(hideRegex, 'i'); } catch (_) {} }
    const sourceRows = viewMode === 'active' ? connections : viewMode === 'closed' ? closedConnections : [...connections, ...closedConnections];
    groupsBtn.hidden = groupBy === 'none';
    const rowsToShow = [...sourceRows].sort((a, b) => {
      const ma = a.metadata || {}, mb = b.metadata || {};
      const chainsOf = (c, m) => Array.isArray(c.chains) ? c.chains.join(' › ')
        : (Array.isArray(m.chains) ? m.chains.join(' › ') : '');
      const valueOf = (c, m) => {
        switch (sort.value) {
          case 'type': return m.type || '';
          case 'rule': return [c.rule, c.rulePayload].filter(Boolean).join(' ');
          case 'chains': return chainsOf(c, m);
          case 'sourceIP': return m.sourceIP || '';
          case 'inboundUser': return m.inboundUser || m.inboundName || m.inbound || m.inboundPort || '';
          default: return m.host || m.destinationIP || '';
        }
      };
      let n;
      if (sort.value === 'time') n = (Date.parse(a.start || '') || 0) - (Date.parse(b.start || '') || 0);
      else if (sort.value === 'download') n = Number(a.download || 0) - Number(b.download || 0);
      else if (sort.value === 'upload') n = Number(a.upload || 0) - Number(b.upload || 0);
      else if (sort.value === 'downloadSpeed') n = Number(a.downloadSpeed || 0) - Number(b.downloadSpeed || 0);
      else if (sort.value === 'uploadSpeed') n = Number(a.uploadSpeed || 0) - Number(b.uploadSpeed || 0);
      else n = String(valueOf(a, ma)).localeCompare(String(valueOf(b, mb)), undefined, { numeric: true, sensitivity: 'base' });
      return descending ? -n : n;
    });
    rows.replaceChildren(h('div', { class: 'zconn-count', text: `${viewMode === 'closed' ? '已关闭' : '活跃'}连接 ${rowsToShow.length}` }));
    if (!rowsToShow.length) rows.append(note(viewMode === 'closed' ? '暂无已关闭连接。' : '当前没有活动连接。'));
    let lastGroup = null;
    rowsToShow.forEach((conn, i) => {
      const m = conn.metadata || {}, host = m.host || m.destinationIP || '未知目标';
      const inboundLabel = connectionInboundLabel(m);
      const groupLabel = groupBy === 'host' ? host : groupBy === 'inbound' ? inboundLabel : groupBy === 'rule' ? (conn.rule || '无规则') : '';
      const groupId = `${groupBy}:${groupLabel}`;
      if (groupBy !== 'none' && groupLabel !== lastGroup) {
        lastGroup = groupLabel;
        rows.append(h('button', { type: 'button', class: 'zconn-group', 'aria-expanded': String(!collapsedGroups.has(groupId)),
          onclick: e => { if (collapsedGroups.has(groupId)) collapsedGroups.delete(groupId); else collapsedGroups.add(groupId); e.currentTarget.setAttribute('aria-expanded', String(!collapsedGroups.has(groupId))); renderRows(); } },
          h('span', {}, groupBy === 'host' ? '主机' : groupBy === 'inbound' ? '入站' : '规则', h('strong', { text: groupLabel })),
          h('span', { class: 'zconn-group-count', text: String(rowsToShow.filter(x => { const xm=x.metadata||{}; return (groupBy==='host'?(xm.host||xm.destinationIP||'未知目标'):groupBy==='inbound'?connectionInboundLabel(xm):(x.rule||'无规则'))===groupLabel; }).length) })));
      }
      const inCollapsedGroup = groupBy !== 'none' && collapsedGroups.has(groupId);
      const destination = m.destinationPort ? `${host}:${m.destinationPort}` : host;
      const from = [m.sourceIP, m.sourcePort].filter(Boolean).join(':') || '未知来源';
      const via = Array.isArray(conn.chains) ? conn.chains : (Array.isArray(m.chains) ? m.chains : []);
      // Zashboard 的连接副标题对应 metadata.type（例如 Inner），而非 inboundUser（可能是 0）。
      const incoming = m.type || '未知';
      const time = conn.start ? new Date(conn.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : `连接 ${i + 1}`;
      const bytes = h('span', { class: 'zconn-bytes' },
        h('span', { class: 'down', html: `${icon('<path d="M12 3v12m-5-5 5 5 5-5M5 19h14"/>')} ${fmtBytes(conn.download || 0)}` }),
        h('span', { class: 'up', html: `${icon('<path d="M12 21V9m-5 5 5-5 5 5M5 5h14"/>')} ${fmtBytes(conn.upload || 0)}` }));
      const closeOne = h('button', { class: 'zconn-close', type: 'button', hidden: !!conn._zClosed, title: '关闭连接', 'aria-label': `关闭 ${destination}`,
        html: icon('<path d="m6 6 12 12M18 6 6 18"/>'), onclick: async e => {
          e.stopPropagation(); try { await controller.request('DELETE', '/connections/' + encodeURIComponent(String(conn.id))); uiToast('已关闭连接'); void refresh(); } catch (_) { uiToast('关闭连接失败'); }
        } });
      const routeLine = h('div', { class: 'zconn-route-line' }, h('span', { class: 'zconn-chain', title: via.join(' → '), text: via.length ? via.join('  ›  ') : '—' }),
        h('span', { class: 'zconn-speed', text: `↓ ${fmtBytes(conn.downloadSpeed || 0)}/s` }), closeOne);
      const rule = conn.rule ? `RuleSet: ${conn.rule}${conn.rulePayload ? ' · ' + conn.rulePayload : ''}` : '—';
      const proc = [m.process, m.processPath].filter((v, n, a) => v && a.indexOf(v) === n).join(' · ') || '—';
      const visibleSearch = [destination, incoming, m.network, via.join(' '), rule, proc].join(' ');
      const allSearch = [visibleSearch, host, from, m.type, m.processPath].join(' ');
      const haystack = searchAllFields ? allSearch : visibleSearch;
      const matches = !q || !re || re.test(haystack);
      const hideByRegex = !!(hideRe && hideRe.test(allSearch));
      const hidden = inCollapsedGroup || (sourceFilter.value && sourceFilter.value !== String(m.sourceIP || '未知来源')) || (q && re && !matches) || hideByRegex;
      let addRuleLongPressed = false;
      // 长按结束后很快清掉标记：若长按未产生随后的 click，也不会把下一次点按吞掉
      const clearAddRuleLongPress = () => { if (addRuleLongPressed) setTimeout(() => { addRuleLongPressed = false; }, 300); };
      // 进程行：有进程（find-process-mode 非 strict 时才会有）才支持长按加入路由规则；没有则保持原行为
      const procLine = h('div', { class: 'zconn-card-meta', text: proc });
      if (m.process || m.processPath) {
        let procLongPressed = false;
        const clearProcLongPress = () => { if (procLongPressed) setTimeout(() => { procLongPressed = false; }, 300); };
        procLine.title = '长按加入路由规则';
        procLine.onpointerup = clearProcLongPress;
        procLine.onpointercancel = clearProcLongPress;
        procLine.onclick = e => { if (procLongPressed) { procLongPressed = false; e.stopPropagation(); } };
        procLine.oncontextmenu = e => {
          e.preventDefault(); e.stopPropagation();
          procLongPressed = true;
          quickAddProcessRuleSheet({ process: m.process, processPath: m.processPath });
        };
      }
      const row = h('article', { class: `zconn-card${conn._zClosed ? ' is-closed' : ''}`, hidden },
        h('div', { class: 'zconn-card-head' }, h('strong', { class: 'zconn-copyable', text: destination, title: '点按复制，长按加入路由规则', onclick: e => {
            e.stopPropagation();
            if (addRuleLongPressed) { addRuleLongPressed = false; return; }
            void copyConnectionText(destination, '地址');
          }, onpointerup: () => clearAddRuleLongPress(), onpointercancel: () => clearAddRuleLongPress(), oncontextmenu: e => {
            // 手机长按会触发 contextmenu：阻止系统菜单与随后的点按复制，改为打开快捷加规则弹层
            e.preventDefault(); e.stopPropagation();
            addRuleLongPressed = true;
            quickAddRuleSheet({ host: m.host, ip: m.destinationIP });
          } }), h('time', { text: time })),
        h('div', { class: 'zconn-card-sub' }, h('span', { text: `${incoming} | ${String(m.network || 'tcp').toLowerCase()}` }), bytes),
        routeLine,
        h('div', { class: 'zconn-card-meta', text: `RuleSet: ${rule === '—' ? '—' : rule.replace(/^RuleSet: /, '')}` }),
        procLine);
      row.title = `${from} · ${m.type || '连接'}`;
      row.onclick = () => {
        let detailMode = 'overview';
        let detailConn = conn;
        const detailPane = h('div', { class: 'zconn-detail-pane' });
        const tabsDetail = h('div', { class: 'zconn-detail-tabs' });
        let detailFlowRefs = null;
        let detailProxyLoadToken = 0;
        let detailProxyContainer = null;
        const loadConnectionProxyGroups = async container => {
          const token = ++detailProxyLoadToken;
          container.replaceChildren(note('正在读取当前连接涉及的代理组…'));
          try {
            const chains = Array.isArray(detailConn.chains) ? detailConn.chains : via;
            const cards = await renderConnectionProxyGroupCards(chains);
            if (!container.isConnected || token !== detailProxyLoadToken || detailMode !== 'proxies') return;
            if (!cards.length) { container.replaceChildren(note('当前连接代理链中没有可切换的代理组。')); return; }
            container.replaceChildren(...cards);
          } catch (error) {
            if (container.isConnected && token === detailProxyLoadToken) container.replaceChildren(note('读取代理组失败：' + String(error?.message || error)));
          }
        };
        const refreshDetailProxySelection = event => {
          if (detailMode !== 'proxies' || !detailProxyContainer?.isConnected) return;
          const groupName = String(event.detail?.group || ''), nodeName = String(event.detail?.node || '');
          const groupCard = [...detailProxyContainer.querySelectorAll('.connection-proxy-group')]
            .find(card => card.dataset.proxyGroup === groupName);
          if (!groupCard || !nodeName) return;
          const current = groupCard.querySelector('.proxy-group-now-text');
          if (current) current.textContent = nodeName;
          groupCard.querySelectorAll('.proxy-node').forEach(node => {
            const selected = node.dataset.proxyNode === nodeName;
            node.classList.toggle('selected', selected);
            node.setAttribute('aria-pressed', String(selected));
          });
        };
        window.addEventListener('mihomo-proxy-node-changed', refreshDetailProxySelection);
        const detailTab = (key, label) => h('button', { type: 'button', class: key === detailMode ? 'active' : '', text: label, onclick: () => { detailMode = key; paintDetail(); } });
        const overviewTab = detailTab('overview', '概览'), rawTab = detailTab('raw', '原始信息'), flowTab = detailTab('flow', '流量'), proxyTab = detailTab('proxies', '代理链');
        tabsDetail.append(overviewTab, rawTab, flowTab, proxyTab);
        const paintDetail = () => {
          [overviewTab, rawTab, flowTab, proxyTab].forEach((b, i) => b.classList.toggle('active', ['overview', 'raw', 'flow', 'proxies'][i] === detailMode));
          const dm = detailConn.metadata || m;
          const detailSection = (title, entries) => h('section', { class: 'zconn-detail-section' },
            h('h4', { text: title }),
            h('div', { class: 'zconn-detail-grid' }, ...entries.flatMap(([label, raw]) => {
              const empty = raw === undefined || raw === null || raw === '';
              const value = empty ? '—' : String(raw);
              return [
                h('span', { class: 'zconn-detail-label', text: label }),
                h('strong', { class: empty ? 'zconn-detail-value' : 'zconn-detail-value zconn-copyable', text: value,
                  title: empty ? '' : '点按复制', onclick: empty ? null : () => copyConnectionText(value, label) }),
              ];
            })));
          const endpoint = (ip, port) => ip ? `${String(ip).includes(':') && !String(ip).startsWith('[') ? `[${ip}]` : ip}${port ? ':' + port : ''}` : '—';
          const start = detailConn.start ? new Date(detailConn.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
          const chains = Array.isArray(detailConn.chains) ? detailConn.chains : via;
          const overview = h('div', { class: 'zconn-detail-overview' },
            detailSection('基本信息', [['ID', detailConn.id], ['开始时间', start], ['规则', detailConn.rule], ['规则载荷', detailConn.rulePayload]]),
            detailSection('流量', [['下载', fmtBytes(detailConn.download || 0)], ['上传', fmtBytes(detailConn.upload || 0)],
              ['下载速率', `${fmtBytes(detailConn.downloadSpeed || 0)}/s`], ['上传速率', `${fmtBytes(detailConn.uploadSpeed || 0)}/s`]]),
            detailSection('元数据', [['网络', dm.network], ['类型', dm.type], ['主机', dm.host], ['嗅探主机', dm.sniffHost], ['DNS 模式', dm.dnsMode]]),
            detailSection('来源与目标', [['来源', endpoint(dm.sourceIP, dm.sourcePort)],
              ['目标', endpoint(dm.destinationIP || dm.host, dm.destinationPort)], ['远程目标', dm.remoteDestination]]),
            detailSection('入站', [['入站名称', dm.inboundName], ['入站地址', endpoint(dm.inboundIP, dm.inboundPort)], ['入站用户', dm.inboundUser]]),
            detailSection('进程', [['进程', dm.process], ['进程路径', dm.processPath], ['UID', dm.uid]]),
            h('section', { class: 'zconn-detail-section' }, h('h4', { text: '代理链' }),
              h('div', { class: 'zconn-detail-chains' }, ...(chains.length ? chains : ['—']).map(name => h('span', { class: 'zconn-detail-chain', text: name })))),
            dm.specialProxy || dm.specialRules ? detailSection('特殊规则', [['特殊代理', dm.specialProxy], ['特殊规则', dm.specialRules]]) : null);
          detailFlowRefs = [
            h('div', { text: `↓ 下载总量  ${fmtBytes(detailConn.download || 0)}` }),
            h('div', { text: `↑ 上传总量  ${fmtBytes(detailConn.upload || 0)}` }),
            h('div', { text: `↓ 下载速率  ${fmtBytes(detailConn.downloadSpeed || 0)}/s` }),
            h('div', { text: `↑ 上传速率  ${fmtBytes(detailConn.uploadSpeed || 0)}/s` }),
          ];
          const flow = h('div', { class: 'zconn-detail-flow' }, ...detailFlowRefs);
          const proxies = h('div', { class: 'zconn-detail-proxies' });
          detailProxyContainer = detailMode === 'proxies' ? proxies : null;
          detailPane.replaceChildren(detailMode === 'raw' ? h('pre', { class: 'zconn-raw zconn-copyable', title: '点按复制原始信息', text: JSON.stringify(detailConn, null, 2),
            onclick: () => copyConnectionText(JSON.stringify(detailConn, null, 2), '原始信息') })
            : detailMode === 'flow' ? flow : detailMode === 'proxies' ? proxies : overview);
          if (detailMode === 'proxies') void loadConnectionProxyGroups(proxies);
        };
        paintDetail();
        const detailId = String(conn.id);
        const detailClose = openChildSheet('连接详情', tabsDetail, detailPane);
        detailClose.onClose = () => {
          window.removeEventListener('mihomo-proxy-node-changed', refreshDetailProxySelection);
          detailProxyLoadToken++;
          detailProxyContainer = null;
        };
        detailState = {
          id: detailId,
          update: latest => {
            if (!detailPane.isConnected || !detailClose.isCurrent()) {
              if (detailState?.id === detailId) detailState = null;
              return;
            }
            detailConn = latest;
            if (detailMode === 'flow' && detailFlowRefs?.every(el => el.isConnected)) {
              detailFlowRefs[0].textContent = `↓ 下载总量  ${fmtBytes(detailConn.download || 0)}`;
              detailFlowRefs[1].textContent = `↑ 上传总量  ${fmtBytes(detailConn.upload || 0)}`;
              detailFlowRefs[2].textContent = `↓ 下载速率  ${fmtBytes(detailConn.downloadSpeed || 0)}/s`;
              detailFlowRefs[3].textContent = `↑ 上传速率  ${fmtBytes(detailConn.uploadSpeed || 0)}/s`;
            }
          },
        };
        setSheetFooter(h('button', { type: 'button', class: 'btn block', text: '返回连接', onclick: () => {
          if (detailState?.id === detailId) detailState = null;
          detailClose();
        } }));
      };
      rows.append(row);
    });
  };
  const applySnapshot = result => {
    if (!close.isInCurrentStack()) return;
    const latest = Array.isArray(result?.connections) ? result.connections : [];
    updateConnectionRates(latest);
    // Like Zashboard, continue advancing per-connection baselines while paused, but
    // do not replace/render the visible connection list until the user resumes.
    if (paused) return;
    const activeIds = new Set(latest.map(c => String(c.id)));
    const liveIds = new Set(connections.map(c => String(c.id)));
    const newlyClosed = connections.filter(c => !activeIds.has(String(c.id)) && liveIds.has(String(c.id)))
      .map(c => ({ ...c, _zClosed: true, _zClosedAt: Date.now() }));
    if (newlyClosed.length) closedConnections = [...newlyClosed, ...closedConnections].slice(0, 100);
    closedConnections = closedConnections.filter(c => Date.now() - c._zClosedAt < 30 * 60 * 1000);
    connections = latest;
    if (detailState) {
      const updatedDetail = latest.find(c => String(c.id) === detailState.id);
      if (updatedDetail) detailState.update(updatedDetail);
    }
    activeTab.textContent = `活跃 ${connections.length}`;
    allTab.textContent = `${viewMode === 'closed' ? '已关闭' : '全部'} ${connections.length + closedConnections.length} ▾`;
    const sourceIPs = [...new Set([...connections, ...closedConnections].map(c => String(c.metadata?.sourceIP || '未知来源')))].sort();
    const old = sourceFilter.value;
    sourceFilter.setOptions([['', '全部'], ...sourceIPs.map(ip => [ip, ip])]);
    sourceFilter.value = sourceIPs.includes(old) ? old : '';
    // Child sheets detach the parent list from the shared sheet content. Avoid rebuilding
    // dozens of hidden cards during the detail sheet's entry animation / live stream.
    if (rows.isConnected) renderRows();
  };
  const refresh = async () => {
    if (busy || paused || !close.isInCurrentStack()) return;
    busy = true;
    try { applySnapshot(await getConnections()); }
    catch (_) { if (close.isCurrent() && !rows.querySelector('.zconn-card')) rows.replaceChildren(note('读取活动连接失败，请稍后重试。')); }
    finally { busy = false; }
  };
  search.oninput = renderRows; sourceFilter.onchange = renderRows; sort.onchange = renderRows;
  clear.onclick = () => { search.value = ''; renderRows(); search.focus(); };
  sortBtn.onclick = () => {
    descending = !descending;
    sortBtn.innerHTML = icon(descending ? sortDownPath : sortUpPath);
    renderRows();
  };
  groupsBtn.onclick = () => {
    const labels = [...new Set(connections.map(c => { const m=c.metadata||{}; return groupBy==='host'?(m.host||m.destinationIP||'未知目标'):groupBy==='inbound'?connectionInboundLabel(m):(c.rule||'无规则'); }))];
    const ids = labels.map(label => `${groupBy}:${label}`);
    if (ids.length && ids.every(id => collapsedGroups.has(id))) ids.forEach(id => collapsedGroups.delete(id));
    else ids.forEach(id => collapsedGroups.add(id));
    renderRows();
  };
  settingsBtn.onclick = () => {
    const groupCtl = selectCtl([['none', '不分组'], ['host', '主机'], ['inbound', '入站'], ['rule', '规则']], groupBy, { title: '连接分组' });
    groupCtl.classList.add('zconn-settings-select');
    groupCtl.onchange = () => { groupBy = groupCtl.value; collapsedGroups.clear(); saveConnectionSettings(); renderRows(); };
    const hideRule = h('button', { type: 'button', class: `btn block ${hideDetails ? 'pri' : ''}`, text: hideDetails ? '显示规则与进程详情' : '隐藏规则与进程详情', onclick: e => {
      hideDetails = !hideDetails; saveConnectionSettings(); e.currentTarget.classList.toggle('pri', hideDetails);
      e.currentTarget.textContent = hideDetails ? '显示规则与进程详情' : '隐藏规则与进程详情'; body.classList.toggle('zconn-hide-details', hideDetails);
    } });
    const closeSettings = openChildSheet('连接设置', h('div', { class: 'zconn-settings' },
      h('div', { class: 'f-row' }, h('div', { class: 'f-label' }, '连接分组'), h('div', { class: 'f-ctl' }, groupCtl)),
      h('div', { class: 'f-desc', text: '按主机、入站或规则归类连接；重新刷新时保留当前分组设置。' }),
      h('div', { class: 'f-row' }, h('div', { class: 'f-label' }, '隐藏匹配 Regex'),
        h('div', { class: 'f-ctl' }, h('input', { type: 'text', class: 'zconn-hide-regex', value: hideRegex, placeholder: '例如：广告|追踪', oninput: e => {
          hideRegex = e.target.value;
          saveConnectionSettings();
          renderRows();
        } }))),
      h('div', { class: 'f-row' }, h('div', { class: 'f-label' }, '扩展详情'), h('div', { class: 'f-ctl' }, hideRule))));
    setSheetFooter(h('button', { class: 'btn pri block', text: '完成', onclick: closeSettings }));
  };
  linkBtn.onclick = () => {
    quickFilterEnabled = !quickFilterEnabled;
    saveConnectionSettings();
    linkBtn.innerHTML = icon(quickFilterEnabled ? unlinkPath : linkPath);
    linkBtn.title = quickFilterEnabled ? '显示匹配连接' : '隐藏匹配连接';
    linkBtn.setAttribute('aria-label', linkBtn.title);
    linkBtn.setAttribute('aria-pressed', String(quickFilterEnabled));
    renderRows();
  };
  pauseBtn.onclick = () => {
    paused = !paused;
    pauseBtn.innerHTML = icon(paused ? '<path d="M8 5v14l11-7z"/>' : '<path d="M8 5v14M16 5v14"/>');
    pauseBtn.title = paused ? '恢复自动刷新' : '暂停自动刷新';
    pauseBtn.setAttribute('aria-label', pauseBtn.title);
    pauseBtn.classList.remove('selected');
    if (!paused) void refresh();
  };
  activeTab.onclick = () => { viewMode = 'active'; tabMenu.hidden = true; syncTabs(); renderRows(); };
  allTab.onclick = () => { tabMenu.hidden = !tabMenu.hidden; };
  document.addEventListener('pointerdown', closeTabMenuOutside, true);
  closeAllBtn.onclick = async () => { try { await controller.request('DELETE', '/connections'); uiToast('已关闭全部连接'); void refresh(); } catch (_) { uiToast('关闭全部连接失败'); } };
  connectionUnsubscribe = subscribeConnections(snapshot => {
    connectionLastStreamAt = Date.now();
    applySnapshot(snapshot);
  });
  // The WebSocket delivers the initial payload as well as live updates; the timer below
  // only polls HTTP when that stream is unavailable.
  timer = setInterval(() => {
    if (!close.isInCurrentStack()) {
      stop();
      document.removeEventListener('pointerdown', closeTabMenuOutside, true);
    } else if (!connectionLastStreamAt || Date.now() - connectionLastStreamAt > 3000) {
      void refresh(); // fallback only while the /connections stream is unavailable/stale
    }
  }, 2000);
  // 首屏立即拉一次：此前只等 WS 首包 / 2 秒后的轮询。暂存路由规则后配置处于未保存
  //（dirty）状态，控制器直连被安全门挡住、WS 建不起来，只能走执行桥慢查——等 2 秒
  // 轮询才出首屏会显得比之前慢很多；立即拉一次至少首屏不等这个 tick。
  void refresh();
}


// 取一次网速读数（单飞）。连接数顺带算一个：主页那张卡上「连接 N」用得上，
// 但只在控制器可用时取，失败就不写（显示「—」而不是 0）。
//
// 采样基线走「前端持有 + 参数回传」：脚本每次执行都是新 shell，算速率必须有
// 上一次读数。早先完全依赖服务端的 run/net.sample 文件，真机上它没能落盘，
// 于是每次调用都是首帧 —— ready 恒 0、界面永远「—」，而连接数（走控制器）
// 正常，表现成「只有网速坏了」。现在把上一次采样随参数带过去：
//     net-speed <ms> <rx> <tx>
// 脚本会校验（非数字 / 未来时间戳一律不信任），不信任时自己 sleep 250ms 自采。
// 带了基线就不用等那 250ms —— 常态下这条请求仍然是一次 read。
// 主数据源：控制器 /connections 的 downloadTotal / uploadTotal。
//
// 这是内核自己累计的字节数，取一次常规 HTTP 请求就有，**不经过 shell 执行桥、
// 不碰任何落盘文件**。真机上「连接 N」一直正常刷新（同一份 /connections），
// 而 net-speed 恒 0 —— 差别就在后者要走设备文件系统。既然用户要的是「实时
// 流量」，内核自己的计数比网卡层差分更贴近实际，且在这台设备上确定可用。
//
// 需要两次采样才能算速率，基线放在前端内存里（不入 localStorage：切页重载后
// 重新建立基线即可，2 秒就回来了）。
let connBase = null;   // { rx, tx, at }

function sampleNetFromConnections(d) {
  const rxTotal = Number(d && d.downloadTotal);
  const txTotal = Number(d && d.uploadTotal);
  if (!isFinite(rxTotal) || !isFinite(txTotal)) return null;
  const conns = Array.isArray(d && d.connections) ? d.connections.length : null;
  const now = Date.now();
  let rx = 0, tx = 0, ready = 0;
  if (connBase) {
    const dt = (now - connBase.at) / 1000;
    if (dt >= 0.4) {
      const drx = rxTotal - connBase.rx, dtx = txTotal - connBase.tx;
      rx = drx < 0 ? 0 : Math.round(drx / dt);
      tx = dtx < 0 ? 0 : Math.round(dtx / dt);
      ready = 1;
    } else if (lastNet) {
      rx = lastNet.rx_bps; tx = lastNet.tx_bps; ready = 1;
    }
  }
  connBase = { rx: rxTotal, tx: txTotal, at: now };
  return { rx_bps: rx, tx_bps: tx, rx_total: rxTotal, tx_total: txTotal, conns, ready };
}

async function fetchNetSpeedFromController() {
  if (DEMO) return null;
  return sampleNetFromConnections(await getConnections()); // 同一份 /connections 数据也直接更新主页流量卡
}

function applyNetSample(j) {
  if (!j) return null;
  netFails = 0; netNextAt = 0;
  const rx = Number(j.rx_bps) || 0;
  const tx = Number(j.tx_bps) || 0;
  if (Number(j.ready) === 1) {
    netEverReady = true;
    netSamples.push(rx);
    if (netSamples.length > 24) netSamples.shift();
  }
  const rxTotal = Number(j.rx_total) || 0, txTotal = Number(j.tx_total) || 0;
  const devMs = Number(j.ms);
  if (devMs > 0) netBaseline = { ms: devMs, rx: rxTotal, tx: txTotal, at: Date.now() };
  const connsNow = (j.conns != null) ? j.conns : (lastNet ? lastNet.conns : null);
  lastNet = { rx_bps: rx, tx_bps: tx, rx_total: rxTotal,
    tx_total: txTotal, conns: connsNow, at: Date.now() };
  return lastNet;
}

async function fetchNetSpeedOnce() {
  if (DEMO || netBusy) return null;
  netBusy = true;
  try {
    // 首选控制器：纯 HTTP，已在真机验证可用。
    let j = null;
    try {
      j = await fetchNetSpeedFromController();
    } catch (e) {
      j = null;    // 控制器不可用（内核没起 / 面板令牌被拒）→ 落到 shell 采样
    }
    if (!j) {
      // 兜底：设备侧 /proc 采样（网卡层差分）。控制器挂了时它量的是全机流量，
      // 仍然有意义；基线用脚本吐出的设备时钟回传，不依赖它落盘的文件。
      let base = '';
      const s = netBaseline;
      if (s && s.ms > 0 && Date.now() - s.at < 15000) base = ` ${s.ms} ${s.rx} ${s.tx}`;
      const r = await cmdline('net-speed' + base, { timeout: 8000 });
      j = parseJsonLoose(r && r.stdout);
    }
    if (!j) { netFails++; netNextAt = Date.now() + NET_BACKOFF_MS(); return null; }
    return applyNetSample(j);
  } catch (e) {
    netFails++; netNextAt = Date.now() + NET_BACKOFF_MS();
    return null;
  } finally { netBusy = false; }
}

// 网速轮询（2 秒一拍）：与 CPU/内存的资源轮询同一套让路条件——非主页 / 页面不可见 /
// 面板前台 / 正在滑动或切页，一律跳过本轮（不烧桥、不抢帧）。
//
// 失败退避而不是永久停摆：早先写成「连续失败 3 次就 return 到底」，靠下一次整页
// 重绘才重新拉起。真机上这会让心电图**再也不出现**——只要开头三次赶上执行桥忙
// （刚打开面板、内核正在重启、脚本还没装好），这张卡就永久停在 0，用户只能靠
// 切页/下拉侥幸恢复。改成 2s→4s→8s→…→30s 封顶，恢复后立刻回到 2s。
const NET_POLL_MS = 2000;
const NET_BACKOFF_MS = () => Math.min(30000, NET_POLL_MS * Math.pow(2, Math.min(netFails, 4)));
function startNetLoop() {
  if (netTimer || DEMO) return;
  trafficStreamConnected = false;
  trafficLastMessageAt = 0;
  trafficUnsubscribe = subscribeTraffic(sample => {
    trafficLastMessageAt = Date.now();
    const rx = Math.max(0, Number(sample.down) || 0), tx = Math.max(0, Number(sample.up) || 0);
    netSamples.push(rx);
    if (netSamples.length > 24) netSamples.shift();
    netEverReady = true; netFails = 0; netNextAt = 0;
    const downTotal = Number(sample.downTotal), upTotal = Number(sample.upTotal);
    lastNet = { rx_bps: rx, tx_bps: tx,
      rx_total: Number.isFinite(downTotal) && downTotal >= 0 ? downTotal : (lastNet?.rx_total || 0),
      tx_total: Number.isFinite(upTotal) && upTotal >= 0 ? upTotal : (lastNet?.tx_total || 0),
      conns: lastNet ? lastNet.conns : null, at: Date.now() };
    scheduleTrafficCardPaint();
  }, connected => { trafficStreamConnected = connected; });
  const tick = async () => {
    if (panelForeground || current !== 'page-dashboard'
      || document.visibilityState !== 'visible' || userScrollingOrEditing()) return;
    // The same successful /connections response that refreshes the connection count
    // must also refresh totals and derived rates. Do not route this through the
    // separate shell sampler's netBusy gate: a suspended/late shell request can stay
    // pending while connection count keeps moving, freezing the rest of the card.
    let sampled = false;
    if (current === 'page-dashboard' && Number(state.status?.running)) {
      try {
        const d = await getConnections();
        const j = sampleNetFromConnections(d);
        if (j) {
          // While /traffic is actively delivering samples, use /connections only for
          // totals and connection count. Mixing its 2s-derived rate into the live
          // stream makes the displayed number jump back and forth between sources.
          if (lastNet && trafficLastMessageAt
            && Date.now() - trafficLastMessageAt < TRAFFIC_STREAM_HOLD_MS) {
            j.rx_bps = lastNet.rx_bps;
            j.tx_bps = lastNet.tx_bps;
            j.ready = 0;
          }
          applyNetSample(j);
          sampled = true;
        }
      } catch (_) { /* shell fallback below */ }
    }
    if (!sampled && (!netNextAt || Date.now() >= netNextAt)) await fetchNetSpeedOnce();
    paintTrafficCard(trafficRefs);
  };
  netTimer = setInterval(tick, NET_POLL_MS);
  void tick();
}
function stopNetLoop() {
  if (netTimer) { clearInterval(netTimer); netTimer = null; }
  if (trafficUnsubscribe) { trafficUnsubscribe(); trafficUnsubscribe = null; }
  if (trafficPaintTimer) { clearTimeout(trafficPaintTimer); trafficPaintTimer = 0; }
  trafficStreamConnected = false;
  trafficLastMessageAt = 0;
}

let modeRequestId = 0;

const connectionModeTracker = createConnectionModeTracker({
  read: getConnections,
  getContext: () => ({
    running: !!Number(state.status?.running), pid: state.status?.pid || '', epoch: statusEpoch,
    paused: DEMO || panelForeground || current !== 'page-dashboard'
      || document.visibilityState !== 'visible',
    busy: svcBusy || serviceRestartBusy || serviceRestartChain || !!state.saveBusy,
  }),
  onChange: () => { bumpUiRev(); paintDashboardConnectionMode(); },
});
function paintDashboardConnectionMode() {
  if (panelForeground || current !== 'page-dashboard' || document.visibilityState !== 'visible') return;
  document.querySelectorAll('#page-dashboard [data-connection-proxy-mode]').forEach(el => {
    el.textContent = connectionModeTracker.getLabel();
  });
}
onCoreConfigApplied(() => {
  connectionModeTracker.invalidate();
  paintDashboardConnectionMode();
  queueMicrotask(() => { void connectionModeTracker.refresh({ force: true }); });
});
let connectionModeTimer = null;
function refreshDashboardConnectionMode() {
  paintDashboardConnectionMode();
  void connectionModeTracker.refresh();
}
function startConnectionModeLoop() {
  if (connectionModeTimer) return;
  refreshDashboardConnectionMode();
  connectionModeTimer = setInterval(refreshDashboardConnectionMode, 1000);
}

function fmtDur(sec) {
  const p = n => String(n).padStart(2, '0');
  const d = Math.floor(sec / 86400), hh = Math.floor((sec % 86400) / 3600);
  const mm = Math.floor((sec % 3600) / 60), ss = Math.floor(sec % 60);
  return (d ? `${d}天${p(hh)}` : p(hh)) + `:${p(mm)}:${p(ss)}`;
}
function statusSig(st) {
  // 只把「会改变页面结构」的字段放进签名；模式由原位控件同步，避免整卡重建造成选中块闪动。
  // uptime 与运行模式都不应让整张主页重绘。
  if (!st) return 'null';
  return [st.running, st.pid, st.core, st.autostart, st.current_ver,
    st.liuran001_exists, st.jieluojun_exists, st.official_exists, st.liuran001_ver, st.jieluojun_ver, st.official_ver,
    st.controller, st.config_exists].join('|');
}
function dispatchModeStatusChange(previous, next) {
  if (!previous || !next) return;
  if (['mode', 'proxy_mode', 'tproxy', 'tproxy_state'].some(key => previous[key] !== next[key])) {
    window.dispatchEvent(new window.Event('mihomo-mode-changed'));
  }
}
let warnedJsonRepair = false;      // 同一会话只记一次「已自动修复」，避免刷屏

let lastStatusFetchTs = 0;   // 状态获取节流：5 秒心跳（仅概览页）与「落地补一次」共用
let idleStatusT = 0;           // 落地补刷的延后句柄（合并连发，突发期间不落桥）
function startDashLogLoop() {
  if (dashLogTimer) return;
  dashLogTimer = setInterval(() => {
    if (current !== 'page-dashboard' || document.visibilityState !== 'visible') return;   // 离开不烧桥，也不再自杀（落地复用 DOM 时环还在）
    if (panelForeground) return;   // 面板在前台：桥一次都不发（这是面板内卡顿最大的一路争抢）
    if (!dashLogsFn || dashLogBusy || logsPaused || userScrollingOrEditing()) return;   // 突发/拖动中直接跳过本轮：不吃退避额度，停手后 1 秒内恢复
    if (Date.now() < dashLogSkipUntil) return;
    dashLogBusy = true;
    Promise.resolve(dashLogsFn()).then((changed) => {
      if (changed) { dashLogStreak = 0; dashLogSkipUntil = 0; }
      else { dashLogStreak++; dashLogSkipUntil = Date.now() + Math.min(8000, 1000 << Math.min(3, dashLogStreak - 1)); }
    }).catch(() => { }).finally(() => { dashLogBusy = false; });
  }, 1000);
}

// prefetched：启停/重启命令（start-json / stop-json / restart-json）已经把状态 JSON
// 一并带回来了，直接用它，不再多发一次 status 往返（慢设备上省一两百毫秒）。
// 带回的 JSON 多两个字段：action_rc / action_msg —— 命令失败时把原因弹给用户
// （以前总开关启动失败只会默默弹回，用户什么都看不到）。
async function refreshStatus(showErr = false, background = false, prefetched = null, force = false) {
  if (panelForeground && !force) return;
  if (!force && (panelForeground || (background && userScrollingOrEditing()))) return;
  const requestedModeRev = modeRequestId;
  if (DEMO) {
    state.status = { running: 0, pid: '', core: 'liuran001', mode: 'rule', autostart: 'true', controller: '127.0.0.1:9090', config_exists: 1, liuran001_exists: 0, jieluojun_exists: 0, official_exists: 0, liuran001_ver: '', jieluojun_ver: '', official_ver: '', current_ver: '', uptime: '' };
    if (current === 'page-dashboard') rerenderCurrent();
    return;
  }
  lastStatusFetchTs = Date.now();
  const epoch = statusEpoch;
  const initialLogsP = !prefetched && !state.status && !state.statusErr ? readDashboardLogs() : null;
  let r = prefetched || await cmdline('status');
  if (prefetched && !parseJsonLoose(prefetched && prefetched.stdout)) {
    // 带回的输出不是合法 JSON（老脚本 / 输出被污染）：退回普通 status 读数
    r = await cmdline('status');
  }
  if (initialLogsP) await initialLogsP; // Commit initial status only after logs are cached.
  if (epoch !== statusEpoch) return; // 重启已开始：丢弃重启前发出的 status / status-fast
  if (panelForeground || (background && userScrollingOrEditing())) return;
  let j = parseJsonLoose(r && r.stdout);
  // 配置文本已经由动作入口安全回填，不把 base64 大文本存进长期状态/状态签名。
  if (j && Object.prototype.hasOwnProperty.call(j, 'service_config_b64')) delete j.service_config_b64;
  // 解析靠修复才成功：状态能正常显示，但源头有问题，记一条 WARN 留痕（不打扰用户）
  if (j && lastJsonRepair() && !warnedJsonRepair) {
    warnedJsonRepair = true;
    uiLog('warn', `status 输出含非法字符，${lastJsonRepair()}`, execBrief('status', r, 400));
  }
  if (!j) {
    // 二次尝试：把 stderr 丢掉，并只截取以 { 开头到 } 结尾的那一段再交给前端。
    // 应对「管理器把 stderr 并进 stdout」「环境里有别的东西往 stdout 打字」这类脏输出。
    const r2 = await cmdline("status 2>/dev/null | sed -n '/^{/,/^}/p'");
    const j2 = parseJsonLoose(r2 && r2.stdout);
    if (j2) { uiLog('warn', 'status 首次输出被污染，已用净化模式取回状态', execBrief('status', r, 300)); r = r2; j = j2; }
  }
  if (panelForeground || (background && userScrollingOrEditing())) return;
  if (j) {
    // 启停 ACK 是最小快照；保留已知的安装/版本/配置元数据，严禁在此补发完整 status。
    if (j.status_partial === 1) j = { ...(state.status || {}), ...j };
    // A status request started before the acknowledged PATCH cannot undo that write.
    if (requestedModeRev !== modeRequestId && modeOverride && String(j.pid || '') === modeOverride.pid) {
      j.mode = modeOverride.mode;
      j.mode_src = 'pending';
    }
    const previousStatus = state.status;
    // 网络匹配刚触发启动：res 已把界面打成「启动中」，此时 status 还读不到 pid。
    // 不能用 running=0 把乐观状态盖回去，否则未匹配启用服务会卡在「已停止」好几秒。
    const authoritative = isRestartAuthoritative(prefetched, j);
    if (state.status && state.status.cpu_dbg === 'starting' && !j.running && !authoritative) {
      return;
    }
    // 重启/启停空窗：心跳 / status-fast（也走 prefetched）会读到旧状态（running=0、
    // 仍是旧 pid，或启停在途的反向 running）。只有 start/stop/restart-json（带
    // action_rc）的权威结果才能翻面（见 gapReject）。
    if (gapReject(authoritative, j.running, j.pid)) return;
    state.status = j;
    dispatchModeStatusChange(previousStatus, j);
    if (j.running && j.pid) lastLivePid = String(j.pid);
    // 轻量资源轮询（见 startResourceLoop）曾因后端命令缺席而停摆时，这里给一次重试机会：
    // 状态刷新成功说明后端可用，下一拍就恢复 CPU / 内存的 2 秒刷新。
    resFails = 0;
    maybeScheduleCpuFill(j);   // 见函数注释：尚无值 / 只有占位值时按 cpu_wait_ms 排一次补读
    state.statusErr = null;
    syncUpStart(state.status);
    // 启停命令带回的结果：失败原因直接给用户看（成功时页面状态变化本身就是反馈）
    if (prefetched && j.action_rc != null && Number(j.action_rc) !== 0) {
      const msg = String(j.action_msg || '').trim();
      uiLog('warn', '启停命令返回失败', msg);
      // 优先展示以 ERR/WARN 开头的首行（如「ERR_CONFIG: 配置校验失败…」）；
      // 首行不像结论时才退回末两行（内核时间戳行 + 超时行，以前经常把
      // 「time=…Geosite Matcher…」这种日志中段当成结果弹给用户）。
      uiToast('操作未成功：' + (() => {
        const lines = msg.split('\n').filter(Boolean);
        if (lines.length && /^(ERR|WARN)/.test(lines[0])) return lines[0];
        return lines.slice(-2).join(' ') || '请查看运行日志';
      })(), 5000);
    }
  } else {
    state.status = null;
    // 这里以前只弹个 toast 就完事，用户什么证据都留不下。现在必定写一条日志：
    // 落盘失败也会进浏览器缓存，「工具 → 界面日志」一定拿得到。
    state.statusErr = execBrief('status', r, 600);
    uiLog('error', '状态获取失败（status 输出不是合法 JSON）', state.statusErr);
    if (showErr) uiToast('状态获取失败: ' + ((r && (r.stderr || r.stdout)) || '无输出'), 3000);
  }
  // 运行中的实时 mode 由 status 内部从 API 回读；回读成功（与覆盖值一致）即可丢弃覆盖
  if (modeOverride && state.status) {
    if (String(state.status.pid || '') !== String(modeOverride.pid)) modeOverride = null;   // 内核已重启
    else if (state.status.mode === modeOverride.mode) modeOverride = null;                  // 已同步
    else if (state.status.mode_src === 'live') modeOverride = null;                         // 实时回读与覆盖值不符，以内核为准
  }
  if (initialLogsP) bumpUiRev(); // Hidden dashboard skeleton must also be invalidated.
  // 签名比对与「落地缓存作废」必须和当前在哪一页无关：
  // 在内核页下载完内核时状态就变了（liuran001_exists 0→1），若因为不在概览页就提前
  // return，bumpUiRev() 不会执行，概览页的落地缓存仍被 pageIsFresh 判为新鲜 ——
  // 切回主页复用的是旧 DOM，显示「未安装」，只有重进面板才会刷新。
  void connectionModeTracker.refresh();
  const sig = statusSig(state.status);
  const sigChanged = sig !== lastStatusSig;
  if (sigChanged) {
    lastStatusSig = sig;
    bumpUiRev();            // 运行态变了：所有页面的落地缓存一并作废
  }
  // 概览页：仅当关键状态变化才整体重绘；运行秒数仅定点更新文本，杜绝周期性跳动
  if (document.visibilityState !== 'visible' || current !== 'page-dashboard') return;
  if (sigChanged) rerenderCurrent();
  else { paintUptime(); paintResources(); }
}

// 由「设备采样时刻 - 已运行秒数」得到内核启动的绝对时刻。
// date 与 ps etime 都是整秒截断，各自 ±1 秒，两次轮询的候选值差异最大接近 2 秒；
// 阈值必须严格大于该抖动上限（取 3 秒），否则截断噪声会周期性触发校正，
// 表现为运行时长秒数每隔几次轮询就停顿/回跳一下。真实漂移（换内核之外的异常）才会达到 3 秒。
function restartUiInFlight() {
  return !!(serviceRestartBusy || serviceRestartChain || (typeof state !== 'undefined' && state.saveBusy) || Date.now() < restartQuietUntil);
}
function isRestartAuthoritative(prefetched, j) {
  return !!(prefetched && j && j.action_rc != null);
}
// 重启/启停在途的回包过滤（status 与 res 两个入口共用）：非权威回包里，与启停乐观
// 目标矛盾的 running、空窗里的 running=0、仍是旧实例的 pid 一律不收——只有
// start/stop/restart-json 带回的权威结果（action_rc）才允许翻面；否则旧状态/未起核
// 的回包会把「运行状态卡片」打回去，状态反复横跳。strictPid（res 侧）：running 却
// 没 pid 也不收。
function gapReject(isAuth, running, pid, strictPid) {
  if (isAuth || !restartUiInFlight()) return false;
  if (opTargetRunning != null && !!running !== !!opTargetRunning) return true;
  if (!running) return true;
  if (strictPid && !String(pid || '')) return true;
  if (lastLivePid && String(pid || '') === lastLivePid) return true;
  return false;
}
function syncUpStart(st) {
  if (!st || !st.running) {
    // 重启空窗（旧核已停、新核未起）：别拆掉 cue 钉的 00:00 锚，否则时长会闪成「—」
    if (restartUiInFlight()) return;
    upStartMs = null; upPid = null; upStartPinnedUntil = 0; return;
  }
  const pid = String(st.pid || '');
  const epoch = Number(st.epoch_sec);
  const dev = Number(st.uptime_sec);
  let start = null;
  if (Number.isFinite(epoch) && epoch > 0 && Number.isFinite(dev) && dev >= 0) {
    start = Math.round(epoch * 1000 - dev * 1000);
  } else if (Number.isFinite(dev) && dev >= 0) {
    start = Date.now() - dev * 1000;          // 无 epoch 时的粗略起点
  }
  if (start === null) return;
  const pinned = Date.now() < upStartPinnedUntil;   // 起表钉锚窗口：只挡「同实例」的权威漂移校正
  if (upStartMs === null || pid !== upPid) {
    upStartMs = start;   // 首次 / 换 pid＝新核：必按真实启动时刻归零起表（钉锚不挡换核，反复重启都要重新计时）
    upPid = pid;
    flushPendingUpToast();   // 计时归零这一帧，把待弹的「已开启/已重启」提示一起放出来
    return;
  }  // 首次 / 重启
  if (!pinned && Math.abs(start - upStartMs) >= 3000) { upStartMs = start; upPid = pid; }          // 大幅漂移
}

// 运行时长 = 本地时钟 − 内核启动时刻：严格逐秒 +1，不做任何本地累加
function currentUptimeText() {
  const st = state.status;
  const fromAnchor = () => fmtDur(Math.max(0, Math.floor((Date.now() - upStartMs) / 1000)));
  const rawUptime = () => String((st && st.uptime) || '').replace(/[\x00-\x1f]/g, '').trim();
  if (!st || !st.running) {
    // 重启/启停在途：不要闪「—」。有锚就连续计数（旧值继续走秒，含重启空窗——
    // 不归零也不停表）；锚空＝没有可走的计数（如停止中），给旧值原样或「—」。
    if (restartUiInFlight()) return upStartMs != null ? fromAnchor() : (rawUptime() || '—');
    return '—';
  }
  if (upStartMs === null) return rawUptime() || '—';
  return fromAnchor();
}
function paintUptime() {
  const up = document.querySelector('#page-dashboard [data-uptime]');
  if (!up) return;
  const text = up.querySelector('.marquee-text');
  if (!text) return;
  text.textContent = currentUptimeText();
  observeMarqueeText(up);
}

// CPU / 内存占用：与 uptime 同款定点更新 —— 数值随心跳每次都在变，放进 statusSig
// 会周期性整页重绘，故只按 data-cpu / data-mem 定点换文本（心跳 5s 一拍）。
// cpu_pct 为跨读数差分：内核刚启动 / 刚刷入模块的第一拍没有基线（cpu_dbg=new/short）
// → 显示「CPU …」；若持续不是数值（后端读取失败），把 cpu_dbg 原因直接显示出来
// （如 CPU !stat12），截图即可定位，不用翻日志。
function resText(kind, st) {
  if (kind === 'cpu') {
    const v = st && st.cpu_pct;
    if (typeof v === 'number' && v >= 0) return 'CPU ' + v.toFixed(1) + '%';
    const dbg = st ? String(st.cpu_dbg || '') : '';
    if (!dbg || dbg === 'new' || dbg === 'short') return 'CPU …';
    return 'CPU !' + dbg;
  }
  const k = st && Number(st.mem_kib);
  if (!Number.isFinite(k) || k <= 0) return 'MEM —';
  return k >= 1024 ? 'MEM ' + (k / 1024).toFixed(1) + ' MiB' : 'MEM ' + Math.round(k) + ' KiB';
}
function resBadge(kind, st) {
  const title = kind === 'cpu'
    ? (st && st.cpu_dbg === 'avg'
      ? 'mihomo 进程 CPU 占用（当前为生命期均值，稍后换成实时值）'
      : 'mihomo 进程 CPU 占用（实时窗口差分，每 2 秒刷新）')
    : 'mihomo 进程常驻内存（RSS，每 2 秒刷新）';
  return h('span', { class: 'bd', dataset: { [kind]: '1' }, title },
    h('span', { class: 'bd-text', text: resText(kind, st) }));
}
function syncResourceBadgeMarquee(badgeEl) {
  if (!badgeEl) return;
  const measure = () => {
    const text = badgeEl.querySelector('.bd-text');
    if (!text || !badgeEl.clientWidth) return;
    const css = getComputedStyle(badgeEl);
    const innerWidth = badgeEl.clientWidth - (parseFloat(css.paddingLeft) || 0) - (parseFloat(css.paddingRight) || 0);
    const distance = Math.max(0, text.scrollWidth - innerWidth);
    if (distance > 2) {
      const shift = `${distance + 10}px`;
      if (badgeEl.style.getPropertyValue('--badge-shift') !== shift) {
        badgeEl.style.setProperty('--badge-shift', shift);
      }
      // Keep an existing animation running. On a newly built homepage badge,
      // derive a negative delay from wall-clock time so navigation/remounts resume
      // the shared marquee cycle instead of visibly jumping back to frame zero.
      if (!badgeEl.classList.contains('is-overflow')) {
        badgeEl.style.setProperty('--badge-delay', `-${Date.now() % 10000}ms`);
        badgeEl.classList.add('is-overflow');
      }
    } else {
      badgeEl.classList.remove('is-overflow');
      badgeEl.style.removeProperty('--badge-shift');
    }
  };
  if (typeof ResizeObserver === 'function' && !badgeEl._badgeResizeObserver) {
    badgeEl._badgeResizeObserver = new ResizeObserver(measure);
    badgeEl._badgeResizeObserver.observe(badgeEl);
  }
  requestAnimationFrame(measure);
}
function paintResources() {
  const st = state.status;
  for (const kind of ['cpu', 'mem']) {
    const el = document.querySelector('#page-dashboard [data-' + kind + ']');
    if (el) {
      const text = el.querySelector('.bd-text');
      if (text) text.textContent = resText(kind, st);
      else el.textContent = resText(kind, st);
      // 占位值（生命期均值）与实时值的说明不同，同时把 title 换掉，长按/悬停看到的一直是对的
      const title = kind === 'cpu'
        ? (st && st.cpu_dbg === 'avg'
          ? 'mihomo 进程 CPU 占用（当前为生命期均值，下一拍换成实时值）'
          : 'mihomo 进程 CPU 占用（实时窗口差分，每 2 秒刷新）')
        : 'mihomo 进程常驻内存（RSS，每 2 秒刷新）';
      if (el.title !== title) el.title = title;
    }
  }
  document.querySelectorAll('#page-dashboard .bds .bd').forEach(syncResourceBadgeMarquee);
}

// ---------------- CPU / 内存实时刷新（主页徽标） ----------------
// 状态心跳是 5 秒一拍，而且每次都要陪跑完整 status（API 回读 + 配置扫描）；CPU / 内存
// 若只靠它更新，最快也要等 5 秒才动一次。这里给主页单开一路轻量轮询：后端 `res` 命令
// 只读 /proc（pid 判活 + stat/statm/uptime），取回后只定点换两个徽标的文本 ——
// 不整页重绘、不进 statusSig。
// 节拍 2 秒：与 proc_res_usage 的 2 秒采样窗口对齐（更快只会读到同一个窗口值）。
// 与其它周期工作同一套让路规则：非主页 / 不可见 / 面板前台 / 正在滑动或切页 / 上一次还没回来
// 一律跳过本轮；后端命令不存在（老脚本）时连挂 3 次即自动停摆，等下一次状态刷新再恢复。
const RES_POLL_MS = 1000;
let resTimer = null, resBusy = false, resFails = 0;
// 取一次轻量资源读数并并入 state.status（返回取回的 JSON，失败为 null）。
// 单次只有一个在飞（resBusy 互斥）；内核换了（重启 / 停止）时这一拍作废，
// 等状态心跳把整页带成新的。
async function fetchResourcesOnce() {
  if (DEMO || resBusy) return null;
  resBusy = true;
  const epoch = statusEpoch;
  try {
    const r = await cmdline('res');
    if (epoch !== statusEpoch) return null;
    const j = parseJsonLoose(r && r.stdout);
    if (!j) { resFails++; return null; }
    resFails = 0;
    const cur = state.status;
    if (!cur) return j;
    const runNow = !!j.running;
    const runWas = !!cur.running;
    const pidNow = String(j.pid || '');
    const pidWas = String(cur.pid || '');
    // 网络匹配后台启停只改 pid 文件。完整 status 要回读控制器 API（内核刚起/刚停
    // 时 curl 能堵 3 秒），以前只触发 refreshStatus 就要等十来秒才换「运行中」。
    // 这里先按 res 的 running/pid 改签名并立刻重绘主页，再后台拉一次快状态对齐。
    if (runNow !== runWas || (runNow && pidNow && pidNow !== pidWas)) {
      applyRunningFromRes(cur, j);
      return j;
    }
    if (!runNow || pidNow !== pidWas) return null;
    if (typeof j.cpu_pct === 'number') cur.cpu_pct = j.cpu_pct;
    if (typeof j.cpu_dbg === 'string') cur.cpu_dbg = j.cpu_dbg;
    if (typeof j.mem_kib === 'number') cur.mem_kib = j.mem_kib;
    if (current === 'page-dashboard') paintResources();
    return j;
  } catch (e) {
    resFails++;
    return null;
  } finally {
    resBusy = false;
  }
}
function applyRunningFromRes(cur, j) {
  const runNow = j.running ? 1 : 0;
  // 重启/启停空窗 res 会读到 running=0、仍是旧 pid（或启停在途的反向 running）：
  // 不要把乐观面打回去（见 gapReject）。
  if (gapReject(false, runNow, j.pid, true)) return;
  cur.running = runNow;
  cur.pid = j.pid || '';
  if (runNow && cur.pid) lastLivePid = String(cur.pid);
  if (!runNow) {
    cur.cpu_pct = null;
    cur.cpu_dbg = 'stopped';
    cur.cpu_wait_ms = 0;
    cur.mem_kib = 0;
    cur.uptime = '';
    cur.uptime_sec = 0;
    upStartMs = null;
    upPid = null;
  } else {
    if (typeof j.cpu_pct === 'number') cur.cpu_pct = j.cpu_pct;
    if (typeof j.cpu_dbg === 'string') cur.cpu_dbg = j.cpu_dbg;
    if (typeof j.mem_kib === 'number') cur.mem_kib = j.mem_kib;
  }
  const sig = statusSig(cur);
  if (sig !== lastStatusSig) {
    lastStatusSig = sig;
    bumpUiRev();
    if (document.visibilityState === 'visible' && current === 'page-dashboard' && !panelForeground) {
      rerenderCurrent();
    }
  }
  // 还在校验、pid 没落盘：status-fast 会读到 running=0 把「启动中」盖回去
  if (j.cpu_dbg === 'starting') return;
  // 快状态：跳过 api_mode 的 curl，避免刚启停时堵 3 秒把下一次心跳也挤掉
  refreshStatusFast();
}
let statusFastBusy = false;
async function refreshStatusFast() {
  if (DEMO || panelForeground || statusFastBusy) return;
  if (restartUiInFlight()) return;
  statusFastBusy = true;
  const epoch = statusEpoch;
  try {
    const r = await cmdline('status-fast');
    if (epoch !== statusEpoch || restartUiInFlight()) return;
    const j = parseJsonLoose(r && r.stdout);
    if (j) await refreshStatus(false, false, r);
    else refreshStatus(false, false);
  } catch (e) {
    if (epoch !== statusEpoch || restartUiInFlight()) return;
    refreshStatus(false, false);
  } finally {
    statusFastBusy = false;
  }
}
function startResourceLoop() {
  clearInterval(resTimer);
  resTimer = setInterval(() => {
    if (DEMO) return;
    if (current !== 'page-dashboard' || document.visibilityState !== 'visible') return;
    if (panelForeground) return;
    if (resBusy || resFails >= 3) return;
    // 滚动让路不能饿死启停探测：网络匹配的 running 翻转必须每秒都能看到
    fetchResourcesOnce();
  }, RES_POLL_MS);
}

// 心跳对齐到秒的翻转点，让显示恰好在整秒处跳变（而非任意相位）
let upTimer = null;
function startUptimeTicker() {
  clearTimeout(upTimer);
  const tick = () => {
    if (document.visibilityState === 'visible' && current === 'page-dashboard' && !panelForeground) paintUptime();
    const delay = upStartMs === null ? 1000 : (1000 - ((Date.now() - upStartMs) % 1000));
    upTimer = setTimeout(tick, Math.min(1000, Math.max(120, delay)));
  };
  tick();
}
window.refreshStatus = refreshStatus;

// 上述「CPU 基线提速」的补读定时器：同一时刻最多一个，防止多路 status 并发时堆叠。
// delayMs = 后端给的剩余窗口（cpu_wait_ms）+ 一点余量；0 / 缺省 = 老后端，退回原来的 2.5 秒。
// 上限仍是 2.5s、下限 200ms：补读本身要过一次 exec 桥，排得比桥往返还密只会堆请求；
// 后端每次都回报新的 cpu_wait_ms，所以「短窗口 → 真值」是收敛的，不会越排越多。
// 主页 CPU 出值提速：① 无基线时后端先给「生命期均值」占位（cpu_dbg=avg），首帧即有数；
// ② 尚无值 / 只有占位值时补一次后台读数换成实时窗口值 —— 补读时机不再盲等 2.5s，
//    而是照后端给的 cpu_wait_ms（首次窗口 600ms、稳态 2s 的剩余量）来排；
// ③ 实时值落地后取消未触发的补读。
// 两个入口都要调：boot-data 首屏（进主页看到的第一份状态）与 status 心跳。
function maybeScheduleCpuFill(st) {
  if (!st || current !== 'page-dashboard') return;
  const hasCpu = typeof st.cpu_pct === 'number' && st.cpu_pct >= 0;
  if (hasCpu && st.cpu_dbg !== 'avg') {          // 真值在手：这一轮结束
    cpuFillTries = 0;
    if (cpuEarlyTimer) { clearTimeout(cpuEarlyTimer); cpuEarlyTimer = null; }
    return;
  }
  if (!hasCpu && !st.running) return;            // 没在跑内核：没有可读的进程
  cpuFillTries = 0;
  scheduleCpuEarlyFetch(Number(st.cpu_wait_ms) > 0 ? Number(st.cpu_wait_ms) + 150 : 0);
}

const CPU_FILL_MAX_TRIES = 5;    // 补读次数上限：防后端一直不给值时无休止排队
let cpuEarlyTimer = null, cpuFillTries = 0;
function scheduleCpuEarlyFetch(delayMs = 0) {
  if (cpuEarlyTimer || cpuFillTries >= CPU_FILL_MAX_TRIES) return;
  const delay = Math.min(2500, Math.max(150, Number(delayMs) || 2500));
  cpuEarlyTimer = setTimeout(async () => {
    cpuEarlyTimer = null;
    if (current !== 'page-dashboard') return;
    if (document.visibilityState !== 'visible' || panelForeground) return;
    // 走轻量 res（后端只读 /proc，零 fork，一次往返十几毫秒），而不是整条 status
    // （status 要回读控制器 API、扫配置、还等首屏日志 —— 慢设备上就是几百毫秒起）。
    // 只为把一个 CPU 数字填上，没必要付那份钱。
    const j = await fetchResourcesOnce();
    if (!j) { refreshStatus(false, true); return; }   // 取不到（老后端 / 异常）：退回完整刷新
    const hasCpu = typeof j.cpu_pct === 'number' && j.cpu_pct >= 0;
    if (hasCpu && j.cpu_dbg !== 'avg') return;        // 真值到手
    // 还没到窗口：按后端给的剩余量再排一次（每次都比上一次更接近出值，收敛）
    cpuFillTries++;
    if (cpuFillTries < CPU_FILL_MAX_TRIES) {
      scheduleCpuEarlyFetch(Number(j.cpu_wait_ms) > 0 ? Number(j.cpu_wait_ms) + 150 : 0);
    }
  }, delay);
}

// ---- 启停/重启结果的即时 toast（新实例一确认就弹；链尾兜底按「操作会话」去重） ----
// 会话化：每次操作开始（beginOpToast）开新号。即时提示与链尾兜底同属一次操作只弹
// 一条；下一次操作（哪怕紧接着）照弹。按固定时间窗去重不可靠——真机重启链尾要
// 3 秒以上才回来，窗口一过期即时提示+链尾就双弹。
function beginOpToast() {
  if (typeof window === 'undefined') return;
  window.__mbOpToastSeq = (window.__mbOpToastSeq || 0) + 1;
  window.__mbDoneToastAt = 0;
}
function toastUpDone(msg) {
  if (typeof window !== 'undefined' && window.__mbDoneToastAt && window.__mbDoneToastSeq === window.__mbOpToastSeq) return;
  if (typeof window !== 'undefined') { window.__mbDoneToastAt = Date.now(); window.__mbDoneToastSeq = window.__mbOpToastSeq; }
  uiToast(msg, 2500);
}
function toastDoneFallback(msg, ms) {
  if (typeof window !== 'undefined' && window.__mbDoneToastAt && window.__mbDoneToastSeq === window.__mbOpToastSeq) return;
  if (typeof window !== 'undefined') { window.__mbDoneToastAt = Date.now(); window.__mbDoneToastSeq = window.__mbOpToastSeq; }
  uiToast(msg, ms || 2800);
}

// ---- 「已开启 / 已重启」类提示与运行时长起表对齐 ----
// toast 要落在运行时长归零的那一帧上。判据不能是「命令返回」：tproxy-set 现在会
// 等规则装好才返回（返回时新核往往已经跑了几秒，时长早已在轮询里归零），按下瞬间
// 归零也不对（核心还没起）。这里登记一条待弹提示，由 anchorFresh / syncUpStart 在
// 「确认新核、计时归零」那一刻统一弹出 —— 谁先发现新核都一样，提示与 00:00 同帧。
// 迟迟等不到新核（服务本来没运行 / 启动失败）则由兜底定时器照实弹出，不会吞掉。
const PENDING_UP_TOAST_MS = 10000;
let pendingUpToast = null;
let pendingUpToastTimer = 0;
function armUpToast(msg) {
  // 本次操作已经弹过完成提示了（另一个入口先到）：不再登记，免得兜底定时器补一条
  if (typeof window !== 'undefined' && window.__mbDoneToastAt
    && window.__mbDoneToastSeq === window.__mbOpToastSeq) return;
  pendingUpToast = msg;
  if (pendingUpToastTimer) clearTimeout(pendingUpToastTimer);
  pendingUpToastTimer = setTimeout(() => {
    pendingUpToastTimer = 0;
    if (!pendingUpToast) return;
    const m = pendingUpToast;
    pendingUpToast = null;
    toastDoneFallback(m, 3200);
  }, PENDING_UP_TOAST_MS);
}
function flushPendingUpToast() {
  if (!pendingUpToast) return;
  const m = pendingUpToast;
  pendingUpToast = null;
  if (pendingUpToastTimer) { clearTimeout(pendingUpToastTimer); pendingUpToastTimer = 0; }
  // 同帧把 00:00 画上去：只弹提示、时长还停在旧值的话，看起来就是「又不同步了」
  try { paintUptime(); } catch (e) { /* 绘制失败不影响提示 */ }
  toastUpDone(m);
}
function dropPendingUpToast() {
  pendingUpToast = null;
  if (pendingUpToastTimer) { clearTimeout(pendingUpToastTimer); pendingUpToastTimer = 0; }
}

// 新实例确认时的时长锚点统一处理（起表只发生在这里或 syncUpStart 的「锚空/换 pid」
// 分支，都锚定真实启动时刻，不在按下瞬间）：换 pid＝新核，必归零起表——连按多次
// 重启每次都必须重新计时（钉锚只让路「同实例」的权威漂移校正，绝不能挡住换核归零，
// 否则反复重启几次后时长会一直续着第一次的旧锚）；同 pid 绝不二次归零
// （否则用户看到「记一秒 → 重新开始计时」）。
function anchorFresh(pidStr, reanchor) {
  const anchoredSamePid = !!pidStr && upPid != null && String(upPid) === String(pidStr);
  const fresh = upStartMs === null || !!(pidStr && !anchoredSamePid);
  if (fresh) {
    upStartMs = Date.now();
    if (state.status) state.status.uptime_sec = 0;
  }
  upStartPinnedUntil = Date.now() + 15000;
  if (pidStr) upPid = String(pidStr);
  if (fresh) flushPendingUpToast();   // 起表那一帧弹提示（与 syncUpStart 二选一，谁先到）
}

// ---------------- 启停在途的「快照补位」（总开关按下即显示 pid/时长/资源） ----------------
// start-json 的返回要陪跑整条启动确认与 status 预算，慢设备上要 2~4 秒；但内核本体
// 一起来（pid 文件落盘、/proc 可读）就足以给出 pid / 运行时长 / 内存 / CPU 占位——
// 重进面板之所以「秒出」，就是轻量 status 早把这些读到了。这里并发一路 res 探测
// （只读 /proc，零 fork，一次往返十几毫秒），内核一活立即回填本地状态并整卡重绘，
// 与启停命令什么时候返回解耦。权威状态随后到手会整卡校正（失败翻回、toast 原因）。
async function quickResPaint(el, opts = {}) {
  const oldPid = String(opts.oldPid || '');                 // 内核重启场景：旧 pid，等它换成新 pid
  const stillActive = opts.stillActive || (() => svcBusy);  // 各自入口的在途判定
  const maxTries = opts.maxTries || 12;
  for (let i = 0; i < maxTries; i++) {
    await new Promise(res => setTimeout(res, 350));
    const st = state.status;
    if (!st) return;
    if (st.running && st.pid && String(st.pid) !== oldPid) {        // 新 pid 已在位：收工
      anchorFresh(String(st.pid), opts.reanchor);
      if (typeof opts.onReady === 'function') { try { opts.onReady(); } catch (e) { /* 提示失败不影响主流程 */ } }
      return;
    }
    if (!stillActive()) return;                        // 命令已返回：权威链路已校正，收工
    let j = null;
    try {
      const r = await cmdline('res');
      j = parseJsonLoose(r && r.stdout);
    } catch (e) { /* 桥异常：下一轮再试 */ }
    if (!j || !j.running || !j.pid) continue;          // 内核还没起来：继续探
    if (oldPid && String(j.pid) === oldPid) continue;  // 仍是旧实例：继续等新内核
    st.running = 1;
    st.pid = String(j.pid);
    if (typeof j.mem_kib === 'number') st.mem_kib = j.mem_kib;
    if (typeof j.cpu_pct === 'number') st.cpu_pct = j.cpu_pct;
    if (typeof j.cpu_dbg === 'string') st.cpu_dbg = j.cpu_dbg;
    if (typeof j.cpu_wait_ms === 'number') st.cpu_wait_ms = j.cpu_wait_ms;
    // 刚起来的内核：时长从此刻起表（anchorFresh 统一处理 cue 钉锚与防二次归零）
    anchorFresh(String(j.pid), opts.reanchor);
    renderDashboardKeepingScroll(el);
    maybeScheduleCpuFill(st);   // CPU 占位 → 真值的补读排程（收敛逻辑同心跳入口）
    if (typeof opts.onReady === 'function') { try { opts.onReady(); } catch (e) { /* 提示失败不影响主流程 */ } }
    return;
  }
}

// 用户正在滑动/编辑源码时暂停 5 秒状态心跳：大文本编辑器的滚动重排对周期性
// 轮询很敏感，滑动中每隔几秒一次的 shell 心跳会造成规律性顿挫。
let lastScrollTs = 0;
let lastNavTs = 0;   // 最近一次切页时刻：来回点导航栏时，0.5~1.5s 的间隙比 navPending 宽，轮询专挑缝里钻——
                     // 桥回调落地的那一帧就是「每隔几秒突然顿一下」。用突发冷却把缝也封上。
document.addEventListener('scroll', () => { lastScrollTs = Date.now(); updateToTop(); updateAppbarBand(); }, { capture: true, passive: true });

// 顶栏材质带（仿 KernelSU 的 progressive band）：静止时栏体透明，页面滚动后才淡入模糊带。
// 与 KernelSU 一致——带子随滚动出现，展开（未滚动）时为 0。挂在上面同一个滚动监听里，不新增处理器。
const appbarEl = document.getElementById('appbar');
function updateAppbarBand() {
  if (!appbarEl) return;
  const on = (window.scrollY || window.pageYOffset || 0) > 0;
  if (appbarEl._on !== on) { appbarEl._on = on; appbarEl.classList.toggle('is-scrolled', on); }
}

// 回到顶部：滚过约 0.55 屏后右下角浮现；显隐复用上面既有滚动监听顺带刷新，
// 不新增逐事件处理器（resize 罕见、单独挂一个）。点击平滑回顶，程序滚动同样
// 走这条监听，状态自洽。
const toTopBtn = document.getElementById('toTopBtn');
function updateToTop() {
  if (!toTopBtn) return;
  const vh = window.innerHeight || 800;
  const on = (window.scrollY || window.pageYOffset || 0) > Math.max(240, vh * 0.55);
  if (toTopBtn._on !== on) { toTopBtn._on = on; toTopBtn.classList.toggle('on', on); }
}
if (toTopBtn) {
  toTopBtn.onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
  window.addEventListener('resize', updateToTop, { passive: true });
}
function userScrollingOrEditing() {
  // 外部面板在前台：WebUI 全域静默（见 panelForeground 顶部注释）。
  // 这一条同时罩住日志环、状态心跳、落地补刷与工具页扫描——它们都走这个闸门。
  if (panelForeground) return true;
  if (isInteracting()) return true;   // 拖动排序/长按（core 统一标记）：滚动期间插队的轮询就是「规律性顿一下」
  if (navPending) return true;        // 切页在途（骨架→重渲染→入场动画）：所有周期轮询给过渡让路
  if (Date.now() - lastNavTs < 1600) return true;   // 切页突发冷却：连续点按期间桥完全静默，停手 1.6s 后才恢复
  if (Date.now() - lastScrollTs < 1200) return true;
  const ae = document.activeElement;
  return !!(ae && ae.classList && ae.classList.contains('code-area'));
}

let dotPulseTimer = null;
function pulseStatusDots() {
  if (document.hidden || panelForeground || current !== 'page-dashboard') return;
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.querySelectorAll('#page-dashboard .dot.on').forEach(el => {
    el.classList.remove('pulse');
    void el.offsetWidth;
    el.classList.add('pulse');
  });
}
function startDotPulse() {
  if (dotPulseTimer) return;
  pulseStatusDots();
  dotPulseTimer = setInterval(pulseStatusDots, 2800);
}

function startStatusLoop() {
  clearInterval(statusTimer);
  startDotPulse();
  startConnectionModeLoop();
  // 5 秒心跳只对概览页有意义：以前它在每个页面都跑，一次 status 往返撞上进场动画/切页重渲染，
  // 就是「来回切页每隔几秒顿一下」的主节拍。非概览页改为落地后按需补一次（见 rerenderCurrent）。
  statusTimer = setInterval(() => {
    if (current !== 'page-dashboard') return;
    if (panelForeground) return;   // 面板在前台：状态心跳停摆，配合桥/日志一起让路
    if (document.visibilityState === 'visible' && !userScrollingOrEditing()) {
      refreshStatus(false, true);
      void connectionModeTracker.refresh();
    }
  }, 5000);
  // 运行时长逐秒刷新并对齐到整秒翻转点（不发任何请求）
  startUptimeTicker();
}
// 回到前台时刷新一次状态（无守护进程，不做自动拉起）
// 面板在前台时跳过：从后台切回来不该顺手在面板背后跑一次桥 + 整页重绘
document.addEventListener('visibilitychange', () => {
  uiLog('info', '前后台切换', JSON.stringify(uiStateSnap({ to: document.visibilityState })));
  if (document.hidden) return;
  if (!panelForeground) { refreshStatus(false, true); refreshDashboardConnectionMode(); }
});

// 主页配置校验：先绘制反馈，再进入可能阻塞宿主绘制的原生执行桥。
let configTestBusy = false;
function syncConfigTestButtons() {
  document.querySelectorAll('[data-config-test]').forEach(button => {
    button.disabled = configTestBusy;
    // .qa 的按钮是「图标 + 文字」两段结构：不能整颗 textContent 覆盖（会把图标吃掉）。
    // 有 .lbl 就只改那一段；老式纯文字按钮仍走整颗替换。
    const lbl = button.querySelector('.lbl');
    if (lbl) lbl.textContent = configTestBusy ? '校验中' : '校验';
    else button.textContent = configTestBusy ? '校验中…' : '校验配置';
    button.setAttribute('aria-busy', String(configTestBusy));
  });
}
function waitForConfigTestPaint() {
  return new Promise(resolve => {
    let done = false, frame = null, task = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      if (task !== null) clearTimeout(task);
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      resolve();
    };
    // 后台/旧 WebView 可能暂停 rAF；兜底只保证不挂起，不宣称后台也能绘制。
    const fallback = setTimeout(finish, 250);
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(() => {
        if (done) return;
        frame = requestAnimationFrame(() => {
          if (!done) task = setTimeout(finish, 0);
        });
      });
    } else task = setTimeout(finish, 32);
  });
}
function clearConfigTestToast() {
  const toast = document.getElementById('toast');
  // 不清除用户在等待期间触发的其他通知。
  if (toast?.textContent === '校验中…') toast.hidden = true;
}
async function checkDashboardConfig() {
  if (configTestBusy) return;
  if (state.dirty) { uiToast('请先保存配置'); return; }
  configTestBusy = true;
  syncConfigTestButtons();
  uiToast('校验中…');
  try {
    await waitForConfigTestPaint();
    // 让出绘制期间可能切到配置页产生编辑，不能校验旧的磁盘内容。
    if (state.dirty) { uiToast('请先保存配置'); return; }
    const r = await cmdline('test');
    // stderr 也要收：内核 -t 的报错常走 stderr。
    const out = [(r.stdout || '').trim(), (r.stderr || '').trim()].filter(Boolean).join('\n');
    clearConfigTestToast();
    showTestResult(out);
  } catch (e) {
    clearConfigTestToast();
    uiToast('校验执行失败：' + (e?.message || String(e)), 3200);
  } finally {
    configTestBusy = false;
    syncConfigTestButtons();
    clearConfigTestToast();
  }
}

// 主页重启完整模块服务：停止/启动及接管规则由模块脚本统一处理。
let serviceRestartBusy = false;    // 按钮态：从按下到「新内核确认活」——决定按钮文案/可点
let serviceRestartChain = false;   // 重入护栏：整条校验链（含状态回填）在飞，期间不再接新重启
let cueToken = 0;                  // cueServiceRestartUI 的世代号：只留最新一轮快照探测
let cueInFlight = false;           // 同一轮重启只 cue 一次（主页按钮 + restartService 钩子会各调一次）
let lastLivePid = '';              // 最近一次非空 pid：二次 cue 时 status.pid 已被清空，仍能认出旧实例
function syncServiceRestartButtons() {
  document.querySelectorAll('[data-service-restart]').forEach(button => {
    button.disabled = serviceRestartBusy;
    // 同上：.qa 按钮保留图标，只换文字节点
    const lbl = button.querySelector('.lbl');
    if (lbl) lbl.textContent = serviceRestartBusy ? '重启中' : '重启';
    else button.textContent = serviceRestartBusy ? '重启中…' : '重启服务';
    button.setAttribute('aria-busy', String(serviceRestartBusy));
  });
}
// 「服务重启」的统一 UI 提示：所有重启入口（主页按钮 / 保存配置后重启 / TUN·eBPF
// 选择弹窗）都经 restartService（mihomo-api.js）。按下瞬间只做「启动中」提示
// （pid/资源徽标由 quickResPaint 在新内核一活就补上），运行时长不在按下瞬间归零、
// 也不停表：锚不动＝旧值继续连续计时（含整个重启空窗）。核心重启要几秒，起表过早
// 会让主页比真实核心时长多计整段启动时间；新核确认活/权威 status 到手时由
// anchorFresh / syncUpStart 按 pid 变化归零一次、从 00:00 起表（锚定真实启动时刻）。
// 资源快照只更新显示；轻量 lifecycle ACK 返回即释放按钮，不陪跑完整状态扫描。
function cueServiceRestartUI() {
  try {
    // 主页「重启服务」先 cue 再调 restartService；restartService 入口还会 cue 一次。
    // 第二次会把 pid 已清空当成 oldPid=''，把还没杀掉的旧核当成「新实例」，
    // 立刻弹「服务已重启」，随后真重启又变成「启动中」+ 时长「—」。
    if (cueInFlight) return;
    cueInFlight = true;
    // 重启宽限：所有重启入口（主页按钮 / 保存配置后重启 / TUN·eBPF 选择弹窗）
    // 都经这里。从按下瞬间起，代理页把 /proxies 失败静默当「新核还没就绪」轮询等待，
    // 不再弹红字后停死——重启 ACK 时 invalidateProxyData 还会续一段宽限。
    markCoreStarting();
    statusEpoch++;
    restartQuietUntil = Date.now() + 4000;
    beginOpToast();
    const token = ++cueToken;   // 同一时刻只认最新一次提示：重复 cue（按钮入口 + restartService 钩子）只留一轮探测
    const dashEl = document.getElementById('page-dashboard');
    const prevPid = String((state.status && state.status.pid) || lastLivePid || '');
    if (prevPid) lastLivePid = prevPid;
    if (state.status) {
      state.status.running = 1;
      state.status.pid = '';
      state.status.cpu_dbg = 'starting';
      // 运行时长锚不动＝旧值继续连续计时（不归零、不停表，含整个重启空窗）；
      // 新核确认活时由 anchorFresh / syncUpStart 按 pid 变化归零一次、从 00:00 起表。
      // 不写 upStartPinnedUntil——钉锚会挡住 anchorFresh/syncUpStart 的起表校正。
      if (current === 'page-dashboard' && dashEl) renderDashboardKeepingScroll(dashEl);
    }
    const finishCue = () => { if (cueToken === token) cueInFlight = false; };
    if (!DEMO && dashEl) {
      quickResPaint(dashEl, {
        oldPid: prevPid,
        reanchor: true,
        stillActive: () => cueToken === token && (serviceRestartBusy || serviceRestartChain || !!state.saveBusy),
        onReady: () => {
          const live = String(state.status?.pid || '');
          if (live) lastLivePid = live;
          // PID 出现只负责绘制；按钮与完成提示由真实 lifecycle ACK 统一释放。
        },
      }).catch(() => {}).finally(finishCue);
    } else {
      finishCue();
    }
  } catch (e) {
    cueInFlight = false;
    /* UI 提示绝不阻断重启主流程 */
  }
}
window.__restartUICue = cueServiceRestartUI;
window.__mbBeginOpToast = beginOpToast;
window.__mbToastUpDone = toastUpDone;
window.__mbToastDoneFallback = toastDoneFallback;
async function restartDashboardService() {
  // state.saveBusy 也要算进来：入站页启用 TUN/eBPF 后的「保存并重启」在途时再点重启，
  // 两条链会抢同一把生命周期锁，且先跑完的那条会被后一条的启动空窗盖掉。
  if (serviceRestartBusy || serviceRestartChain || svcBusy || state.saveBusy) {
    uiToast(serviceRestartChain || serviceRestartBusy ? '服务正在重启，请稍候'
      : state.saveBusy ? '正在保存配置，完成后再重启服务' : '服务操作正在进行，请稍候', 2600);
    return;
  }
  if (!state.status?.running) { uiToast('服务未运行，请使用总开关启动'); return; }
  serviceRestartBusy = true;
  serviceRestartChain = true;
  let acknowledged = false;
  // 护栏置起后的一切都在 try 里（含首帧按钮态/提示）：任何一处抛异常都必须走到
  // finally 复位，不能让 serviceRestartChain 永久停在 true 把主页所有点击挡住。
  try {
    syncServiceRestartButtons();
    uiToast('正在重启服务…');
    // 即时绘制新 PID；可再次操作的时点以已释放后端锁的轻量 ACK 为准。
    cueServiceRestartUI();
    await waitForConfigTestPaint();
    const restarted = await restartService();
    acknowledged = true;
    clickDashboardEgressRefreshButton();
    emitCoreConfigApplied();
    // ACK 已在后端释放生命周期锁；不再追加最多三轮完整 status + 1s 间隔。
    await refreshStatus(false, false, restarted);
    if (state.status?.running) {
      // 与总开关启动流程同款收尾：新核确认活后给代理页补一次软刷新。
      // ACK 时点的那次重拉若已在控制器空窗里重试到放弃，这里就地再拉一轮，
      // 节点立刻上屏，不用切页再切回来。
      refreshProxyDataSoft(true);
      toastDoneFallback('服务已重启', 3200);
    } else {
      uiToast('重启未确认运行，请查看运行日志', 3200);
    }
  } catch (e) {
    uiToast((acknowledged ? '重启脚本已执行，但状态刷新失败：' : '服务重启未确认：') + (e?.message || String(e)) + '；请查看运行状态和日志，不会自动重发', 5000);
  } finally {
    serviceRestartBusy = false;
    serviceRestartChain = false;
    restartQuietUntil = Math.max(restartQuietUntil, Date.now() + 1600);
    syncServiceRestartButtons();
    // 重启失败（成功同理）都要当场把主页从「重启中」面解放出来：busy 期间渲染的
    // 代理模式按钮是 disabled，只有整页重绘才会恢复可点。此前失败路径不重绘，
    // 只能等状态心跳的签名变化（慢设备上数秒起步），表现为「重启服务后点代理
    // 模式没反应，切一下页面再切回来才行」。
    if (current === 'page-dashboard') rerenderCurrent();
    // cue 打的「启动中」假面（pid 已清空）也要立即用真实状态校正，不等 5s 心跳
    void refreshStatus(false, false).catch(() => {});
    void connectionModeTracker.refresh();
  }
}

// ================= 主页 =================
PAGE_RENDER['page-dashboard'] = renderDashboardKeepingScroll;
let dashLogTimer = null;
let webAccessDispose = null;   // webAccessCard 上一实例的清理入口（全局监听 + 扫描定时器，dispose 里一起清）
let dashInteractCtl = null;   // 主页全局监听注销句柄：重绘前先 abort 旧的，防逐次叠加
const dashLogCache = { text: '', at: 0 };   // 切页保留已读结果；2.5 秒仅用于控制后台更新频率
let dashboardLogsPending = null;
function readDashboardLogs() {
  if (dashboardLogsPending) return dashboardLogsPending;
  dashboardLogsPending = Promise.resolve().then(() => cmdline('logs 120'))
    .catch(e => ({ errno: -1, stdout: '', stderr: String(e?.message || e) }))
    .then(r => {
      // tail 之类命令的报错末尾常带换行；不裁掉，空行会被逐行卡片画成一张空白卡
      const errText = String(r?.stderr || '').trim();
      const error = !r || Number(r.errno) !== 0
        ? '日志读取失败：' + (errText || '执行桥未返回有效结果') : '';
      dashLogCache.text = error || String(r.stdout || '').trim();
      dashLogCache.at = Date.now();
      return r;
    }).finally(() => { dashboardLogsPending = null; });
  return dashboardLogsPending;
}
let dashLogsFn = null;        // renderDashboard 装载的取日志闭包（模块级环复用，重绘不重建定时器）
let dashLogBusy = false;
let dashLogSkipUntil = 0;     // 自适应退避：连续无新行时 2s/4s/8s 再问，新行出现立刻回到 1s 节奏
let dashLogStreak = 0;
let logsPaused = false;   // 手动暂停日志自动刷新（复制/阅读长日志时用）

// ============================================================
// 外部面板：在 WebUI 内嵌打开，页面不导航 —— 返回时主页不必重新加载
// ------------------------------------------------------------
// 旧做法是 window.open(url, '_blank')：管理器 WebView 不支持多窗口时，这一下会把
// WebUI 整页顶掉，「返回」就变成整页重载（状态/日志重拉、滚动丢失、界面闪一下）。
// 现在改成 WebUI 自己的全屏内嵌层：关掉即回到原样，页面自始至终没离开过，
// 主页的定时器/日志/滚动位置全在原地继续跑。
// 面板自带顶栏，这里不再压一条 WebUI 的头部上去：整屏就是 iframe，只在角落留
// 两个悬浮圆钮（左下返回、右下刷新）。进层用与切页同款的右缘平移，观感一致。
//
// 「刷新」为什么不能简单地 frame.src = url：
//   面板（zashboard / metacubexd 等）都是 hash 路由，切 tab 只改 #/logs、#/connections
//   这类 fragment，服务器和父页面都看不见；而面板与 WebUI 跨域（不同端口），
//   父页面读 frame.contentWindow.location 会被同源策略拦下。于是重写 src 只能写
//   入口 URL，面板重载后自然落回默认 tab（zashboard 的 / 重定向到 proxies）。
//   出路是借浏览器的联合历史：iframe 内的 hash 切换会在同一个 session history
//   里追加条目，且条目里记着完整 URL（含 hash）。把 iframe 导到 about:blank 会追加
//   一条新条目，紧接着 history.back() 回到上一条 —— 正是「面板 + 当时的 hash」，
//   而且 blank↔面板是文档级跳转（不是 bfcache 命中，iframe 文档不会进 bfcache），
//   面板会重新执行并按 hash 落到刷新前的 tab。这一切全程不需要读跨域 location。
//   实测 Chromium / WebKit / Firefox（Android WebView 即 Chromium 内核）：切到任意 tab →
//   刷新后仍在该 tab；父页面收不到 popstate（那次 back 消费的是 iframe 的条目）；
//   「返回」按钮与系统返回键行为不变。Firefox 对「尚未 load 完的��跳转（不是 bfcache 命中，iframe 文档不会进 bfcache），
//   面板会重新执行并按 hash 落到刷新前的 tab。这一切全程不需要读跨域 location。
//   实测 Chromium / WebKit / Firefox（Android WebView 即 Chromium 内核）：切到任意 tab →
//   刷新后仍在该 tab；父页面收不到 popstate（那次 back 消费的是 iframe 的条目）；
//   「返回」按钮与系统返回键行为不变。Firefox 对「尚未 load 完的文档」发起的导航会记成
//   替换而非追加，此时由 popstate 守卫接住并退回整页重载（回到入口 tab，不会弄乱历史）。
// ============================================================
let pembedState = null;   // 当前内嵌层：{ layer, timer, pushedHist, refreshing, ... }
// ---- 面板前台 / WebUI 静默的切换（配 panelForeground 顶部注释一起看）----
// 进场：立刻停掉 WebUI 的周期工作；等面板自己的进场动画（.3s）跑完，再给背景页
// 挂 .panel-open —— 停绘制与常驻动画。之所以要等这 300ms：那正是面板平移进来的过场，
// 背景打底的是主页；一进场就抽掉，会看到面板「滑过一片空白」。
function suspendPanelWork() {
  clearTimeout(panelResumeT);
  clearTimeout(idleStatusT);
  panelForeground = true;
  setBackgroundWorkPaused(true);
}
function markPanelOpenClass(self) {
  clearTimeout(self.hideT);
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const apply = () => { if (pembedState === self) document.documentElement.classList.add('panel-open'); };
  if (reduced) apply();
  else self.hideT = setTimeout(apply, 320);
}
// 退场：面板一收（点返回/手势返回/刷新兜底收尾）就恢复 WebUI。
// 背景页类当场摘掉（退场动画要重新露出主页），状态与日志延后到退场动画之后补一次：
// 同帧发桥 + 整页重绘会和动画抢帧，正是「返回时顿一下」的老来源。
function resumePanelWork() {
  panelForeground = false;
  setBackgroundWorkPaused(false);
  clearTimeout(panelResumeT);
  panelResumeT = 0;
  document.documentElement.classList.remove('panel-open');
  dashLogStreak = 0; dashLogSkipUntil = 0;   // 日志环复位：恢复后第一轮就来新内容，不退避
  if (current !== 'page-dashboard' || document.visibilityState !== 'visible') return;
  // 单次补齐（一次 HTTP 往返）：签名变了才整页重绘。延后 340ms 是为了让位给
  // 退场动画，不是轮询 —— 只发一次。
  panelResumeT = setTimeout(() => {
    panelResumeT = 0;
    if (panelForeground) return;             // 面板又被打开了：这次补齐作废
    paintUptime();                           // 先按本地时钟把秒数直接刷对（不等桥）
    refreshStatus();                         // 一次往返补齐：签名变了才整页重绘
  }, 340);
}
function externalPanelUrl(st) {
  const ctl = (st && st.controller) || (state.cfg && state.cfg['external-controller']) || '127.0.0.1:9090';
  let host = String(ctl).replace(/^0\.0\.0\.0/, '127.0.0.1').replace(/^\*/, '127.0.0.1');
  // 页面开在另一台机器（远程浏览器）时 127.0.0.1 会指到访问者自己，
  // 一律换成页面主机名（面板端口沿用 external-controller 的端口）。
  // 管理器跳转进来时主机名本来就是 127.0.0.1，替换是无操作。
  if (IS_REMOTE && location.hostname) host = host.replace(/^[^:]+/, location.hostname);
  const uiname = (state.cfg && state.cfg['external-ui-name']) || 'ui';
  return 'http://' + host + '/' + uiname;
}
// 只拆 DOM，不动历史：重复点「打开外部面板」时用它原地换层
function teardownExternalPanel() {
  if (!pembedState) return null;
  const s = pembedState; pembedState = null;
  uiLog('info', '外部面板收起', JSON.stringify({ pushedHist: s.pushedHist, refreshing: s.refreshing, panelSeen: s.panelSeen }));
  clearTimeout(s.timer);
  clearTimeout(s.refreshTimer);
  clearTimeout(s.hideT);   // 进场动画后「背景页停绘制」的补挂：层都拆了就别再挂
  clearTimeout(s.nudgeTimer);
  clearInterval(s.closeTimer);
  if (s.resizeFrame) {
    window.removeEventListener('resize', s.resizeFrame);
  }
  if (s.viewportMeta && s.originalViewportContent) s.viewportMeta.content = s.originalViewportContent;
  // 关闭时立即摘掉 iframe，停止面板脚本与在途导航，只让空壳完成退出动画。
  // 延后启动的加载也已取消，旧面板不能在退出后继续占用共享 WebView。
  if (s.frame) { try { s.frame.remove(); } catch (e) { } }
  // 添加退出动画：向右平移出去，动画完成后再移除 DOM
  const layer = s.layer;
  layer.classList.add('pembed-out');
  // 动画时长 300ms，等动画完成后移除
  setTimeout(() => { layer.remove(); }, 300);
  return s;
}
// 刷新流程的守卫：onBlankReady 判定 blank 可能被记成「替换」时才开启的短窗口。窗口内到达的 popstate
// 只可能是我们自己那次 back() 越过面板条目、退到了 WebUI 的条目上 —— 把面板条目压回去、改走兜底重载，
// 面板不关。窗口之外（含 blank 确定为新条目的情形）的 popstate 一律按用户回退处理。
function externalPanelRefreshPop() {
  const s = pembedState;
  if (!s || s.refreshing !== 2 || !s.guardUntil || Date.now() > s.guardUntil) return false;
  if (HIST_OK) { try { history.pushState({ mb: current, mbPanel: 1 }, ''); } catch (e) { } }
  s.fallback();
  return true;
}
// fromPop=true 表示这次关闭由历史回退（系统返回键/手势）触发，历史条目已经弹掉，别再 back()
function closeExternalPanel(fromPop = false) {
  const s = pembedState;
  if (!s) return false;
  // 面板一收就恢复 WebUI：视觉上立刻要露出主页，后台的周期工作也当场解冻
  // （补齐的状态/日志延后到退场动画之后，见 resumePanelWork）
  resumePanelWork();
  // 面板存续期间，它内部滚到边界时的过冲有可能串给背景文档（跨域拦不住），
  // 把位置原样摆回：返回时看到的仍是离开前那一屏，而不是被悄悄挪走一截
  if (panelScrollY0 >= 0 && Math.abs((window.scrollY || 0) - panelScrollY0) > 1) {
    try { window.scrollTo(0, panelScrollY0); } catch (e) { }
  }
  panelScrollY0 = -1;
  const finish = () => {
    teardownExternalPanel();
    if (s.pushedHist && !fromPop) { try { history.back(); } catch (e) { } }
  };
  // 刷新进行中且 iframe 还在 about:blank 上（在途或已落地，几十毫秒到一秒的窗口）：此刻 back() 会被
  // blank 条目吃掉，WebUI 仍停在面板条目上，之后就得多按一次返回。等 iframe 离开 blank（被退掉或被
  // 原地替换）再关；4 秒兜底，届时无论如何都关。刷新已结束（含面板载不出来的兜底收尾）就直接关；
  // 历史回退触发的关闭也没得等，条目已经弹掉了。
  const pending = () => s.refreshing === 1 || (s.refreshing !== 0 && s.atBlank());
  if (!fromPop && s.pushedHist && pending()) {
    if (s.closeTimer) return true;
    const until = Date.now() + 4000;
    s.closeTimer = setInterval(() => {
      if (pembedState !== s) { clearInterval(s.closeTimer); return; }
      if (pending() && Date.now() < until) return;
      clearInterval(s.closeTimer); s.closeTimer = 0;
      finish();
    }, 50);
    return true;
  }
  finish();
  return true;
}
function openEmbeddedExternalUrl(url, title = '外部面板') {
  // 已开着就只换内容、沿用原来那条历史：不能 back() 再 pushState ——
  // back() 是异步的，会在新层弹出之后才到，popstate 里把刚开的新层一起关掉。
  const prev = teardownExternalPanel();
  if (!prev) panelScrollY0 = window.scrollY || 0;   // 换层（prev 存在）时沿用最初那次的位置
  const ippureDesktopLayout = (() => {
    try { return new URL(url, location.href).hostname === 'ippure.com' || new URL(url, location.href).hostname.endsWith('.ippure.com'); }
    catch (_) { return false; }
  })();
  const frame = h('iframe', { class: `pembed-frame${ippureDesktopLayout ? ' pembed-wide' : ''}`, src: url, title });
  // 内嵌被拦/面板没下载/内核没跑时 iframe 只会白着：8 秒没 load 就把出路说出来
  const hint = h('div', { class: 'pembed-hint', hidden: true },
    h('span', { text: '面板一直没出来？多半是内核未运行、外部面板尚未下载，或 WebView 拦了内嵌。' }),
    h('button', { class: 'btn xs', text: '新窗口打开', onclick: () => { window.open(url, '_blank'); } }));
  // refreshing：0 空闲 / 1 已导到 about:blank，等它落地 / 2 已 history.back()，等面板按原 hash 重新载入 / 3 兜底重载中
  const self = { layer: null, frame, timer: 0, pushedHist: false, refreshing: 0, refreshTimer: 0, lenBefore: 0, guardUntil: 0, fallback: null, atBlank: null, closeTimer: 0, panelSeen: false, hideT: 0, nudgeTimer: 0, nudgeTries: 0, resizeFrame: null };
  if (ippureDesktopLayout) {
    // IPPure 在部分 WebView 中会按窄屏/平板断点把广告栏挤成右侧竖列；给 iframe
    // 更宽的桌面布局视口，再整体缩放到屏幕宽度，尽量触发与浏览器相同的多列广告排版。
    // 只改变 iframe 视口，不改写广告内容，也不伪造/修改 User-Agent。
    self.resizeFrame = () => {
      // 电脑上用完整可用宽度，手机/窄窗口下至少用 1280px 桌面布局视口再缩放。
      // 这样宽屏电脑不会只显示 1280px iframe、右侧留空。
      const viewportWidth = self.layer?.clientWidth || document.documentElement.clientWidth || window.innerWidth || 1280;
      const width = Math.max(1280, viewportWidth);
      // 取 layout viewport 而非 visualViewport：后者会随缩放变化，移动端切主题/焦点调整
      // 时可能只剩局部可视宽度，二次缩放后 iframe 会缩成左侧窄条。
      const viewportHeight = window.innerHeight || 720;
      const scale = Math.min(1, viewportWidth / width);
      frame.style.width = `${width}px`;
      // 高度扣掉顶部状态栏让出的 --sat（与 .pembed-frame 的 top 保持一致）
      frame.style.height = `calc((${viewportHeight}px - var(--sat) - var(--nav-bottom)) / ${scale})`;
      frame.style.left = '0'; frame.style.top = 'var(--sat)'; frame.style.bottom = 'auto';
      frame.style.right = 'auto'; frame.style.bottom = 'auto';
      frame.style.transform = `scale(${scale})`;
    };
    self.resizeFrame();
    window.addEventListener('resize', self.resizeFrame);
    // 宿主页面默认禁用双指缩放；IPPure 内嵌期间临时允许 WebView 手势缩放，关闭时恢复。
    self.viewportMeta = document.querySelector('meta[name="viewport"]');
    self.originalViewportContent = self.viewportMeta?.content || '';
    if (self.viewportMeta) {
      const content = self.originalViewportContent.replace(/user-scalable\s*=\s*no/i, 'user-scalable=yes');
      self.viewportMeta.content = /maximum-scale\s*=/.test(content) ? content : `${content}, maximum-scale=5`;
    }
  }
  // 内核还在重启（控制器端口没起来）时，iframe 只会一直白着；以前没有任何人替用户
  // 重试，只能自己点刷新或退出重进 —— 「切到 Tproxy 后面板打开是空的」就是这么来的。
  // 这里在「还没看到面板」时短暂盯一下内核：5 秒一次、最多 12 次（约 1 分钟），
  // 内核一活过来就原地重载一次；面板一旦载入立刻停。
  const stopNudge = () => { clearTimeout(self.nudgeTimer); self.nudgeTimer = 0; };
  const nudge = async () => {
    if (pembedState !== self || self.panelSeen || self.refreshing !== 0) return;
    if (self.nudgeTries >= 12) return;
    self.nudgeTries++;
    let up = false;
    try {
      const r = await cmdline('status-fast', { timeout: 5000 });
      const j = parseJsonLoose(r && r.stdout);
      up = !!(j && (j.running === 1 || j.running === true || j.running === '1'));
    } catch (e) { /* 读不到就当没起来，下一轮再看 */ }
    if (pembedState !== self || self.panelSeen || self.refreshing !== 0) return;
    if (up) { try { frame.contentWindow.location.replace(url); } catch (e) { frame.src = url; } }
    self.nudgeTimer = setTimeout(nudge, 5000);
  };
  const armHint = () => { self.timer = setTimeout(() => { if (pembedState === self) { hint.hidden = false; void nudge(); } }, 8000); };
  armHint();
  const refreshBtn = h('button', { class: 'pembed-tool refresh', title: '刷新面板（停留在当前页）', 'aria-label': '刷新面板',
    onclick: () => refresh() }, h('span', { class: 'ico', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66L20 9M20 4v5h-5"/></svg>' }));
  const setRefreshTimer = (fn, ms) => { clearTimeout(self.refreshTimer); self.refreshTimer = setTimeout(fn, ms); };
  // iframe 是否正停在我们导过去的 about:blank：它继承本页源，location 可读；面板文档跨域，读了会抛
  const atBlank = () => { try { return frame.contentWindow.location.href === 'about:blank'; } catch (e) { return false; } };
  self.atBlank = atBlank;
  const refreshDone = (toast) => {
    clearTimeout(self.refreshTimer); self.refreshTimer = 0;
    self.refreshing = 0; self.guardUntil = 0;
    refreshBtn.classList.remove('spin'); refreshBtn.removeAttribute('aria-busy');
    if (toast) uiToast('面板已刷新', 1400);
  };
  // 兜底：重载回到面板入口（旧行为的效果）。刷新本身不能失败，最坏只是回不到原 tab。
  // 用 location.replace 而不是重写 src：replace 对跨域 frame 也允许调用，且不追加历史条目 ——
  // 否则每刷新一次就多一条 iframe 历史，「返回」得先把这些条目退完才轮到关面板。
  const refreshFallback = () => {
    if (pembedState !== self) return;
    self.refreshing = 3; self.guardUntil = 0;
    setRefreshTimer(() => refreshDone(false), 3000);   // 内核没跑/面板没下载时 load 不会来：3 秒后复位按钮
    try { frame.contentWindow.location.replace(url); } catch (e) { frame.src = url; }
  };
  self.fallback = refreshFallback;
  // about:blank 已落地。back 一步就是「面板 + 刷新前的 hash」：面板文档在导向 blank 时已被卸载
  // （iframe 文档不进 bfcache），这一步会重新加载，并由面板自己的路由按 hash 落回原 tab。
  const onBlankReady = () => {
    if (pembedState !== self || self.refreshing !== 1) return;
    self.refreshing = 2;
    // 历史长度增长 ⇒ blank 确定是新追加的条目，back 恰好回到面板条目，不可能越界。
    // 没增长则二义：要么追加时顺带剪掉了同样多的前进条目（上一次刷新留下的 blank 就是一条），
    // 要么被当成了替换（Firefox 对尚未 load 完的文档会这样做）—— 后者 back 会越过面板条目
    // 落到 WebUI 自己的条目上。只在这种二义情形下开一个短窗口，让 popstate 守卫兜住。
    self.guardUntil = history.length > self.lenBefore ? 0 : Date.now() + 400;
    // 3 秒后还停在 blank：back 没动（条目被回收等）→ 兜底；已离开 blank 说明面板正在载入，
    // 只是慢（冷加载的大 bundle），再等最多 12 秒，到点只复位按钮不打扰它
    setRefreshTimer(() => { if (atBlank()) refreshFallback(); else setRefreshTimer(() => refreshDone(false), 12000); }, 3000);
    try { history.back(); } catch (e) { refreshFallback(); }
  };
  frame.addEventListener('load', () => {
    clearTimeout(self.timer); hint.hidden = true;
    if (pembedState !== self) return;                       // 层已关：别再碰历史
    if (self.refreshing === 1) onBlankReady();
    else if (self.refreshing === 2 || self.refreshing === 3) refreshDone(true);
    else if (atBlank()) {
      // 没在刷新却落到了 about:blank：只可能是有人沿「前进」方向（桌面浏览器的前进键/触控板手势）
      // 走进了上次刷新留在前面的 blank 条目。退一步回到面板，别让人对着白屏
      if (self.panelSeen) { try { history.back(); } catch (e) { } }
    } else { self.panelSeen = true; stopNudge(); }
  });
  // 刷新：about:blank → 等它 load → history.back() 回到面板刷新前那条历史（见本节顶部注释）。
  // 不读跨域 location、不需要面板配合，任何 hash 路由的面板（zashboard / metacubexd / yacd）都适用。
  const refresh = () => {
    if (pembedState !== self || self.refreshing) return;   // 上一次还没落地：忽略连点
    clearTimeout(self.timer); hint.hidden = true; armHint();
    refreshBtn.classList.add('spin'); refreshBtn.setAttribute('aria-busy', 'true');
    if (!HIST_OK || !self.panelSeen) { refreshFallback(); return; }
    self.refreshing = 1;
    self.lenBefore = history.length;
    // about:blank 一般几毫秒内就 load；1 秒没动静时看它到底落没落地：落了就照走，没落就兜底
    setRefreshTimer(() => { if (atBlank()) onBlankReady(); else refreshFallback(); }, 1000);
    try { frame.src = 'about:blank'; } catch (e) { refreshFallback(); }
  };
  const layer = h('div', { class: 'pembed', role: 'dialog', 'aria-label': '外部面板' },
    frame,
    h('button', { class: 'pembed-tool back', html: '<span class="ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg></span>', title: '返回 WebUI（页面不重载）', 'aria-label': '返回 WebUI',
      onclick: () => closeExternalPanel() }),
    refreshBtn,
    hint);
  document.body.append(layer);
  self.layer = layer;
  // 压一条历史：系统返回键/手势先关面板，而不是把 WebUI 弹出栈。
  // 换层（prev 存在）时沿用旧条目，历史里始终只有一条面板记录。
  if (prev && prev.pushedHist) self.pushedHist = true;
  else if (HIST_OK) { try { history.pushState({ mb: current, mbPanel: 1 }, ''); self.pushedHist = true; } catch (e) { } }
  pembedState = self;
  uiLog('info', '外部面板打开', JSON.stringify(uiStateSnap({ reopenOver: !!prev, layerMode: prev ? 'replace' : 'new' })));
  // 面板进前台：WebUI 侧全部让路（周期工作当场停、背景页绘制等进场动画结束再停）
  suspendPanelWork();
  markPanelOpenClass(self);
}
function openExternalPanel(st) {
  openEmbeddedExternalUrl(externalPanelUrl(st), '外部面板');
}
// 代理纯净度报告等外部页面复用主页外部面板的全屏内嵌、返回历史与关闭动画。
window.addEventListener('mihomo-open-external-url', (event) => {
  const url = event.detail && event.detail.url;
  if (typeof url === 'string' && /^https:\/\//i.test(url)) {
    openEmbeddedExternalUrl(url, String(event.detail.title || '外部页面'));
  }
});
// Selection card: valid unsaved replacements show their target mode, explicitly
// marked as a draft. Confirmed backend mode still wins when the draft is clean.
// The hero statistic above remains connection metadata ONLY.
function configuredProxyModeLabel(cfg) {
  const on = v => v === true || v === 'true' || v === 1 || v === '1';
  const ls = Array.isArray(cfg?.listeners) ? cfg.listeners : [];
  const tunOn = on(cfg?.tun?.enable) || ls.some(x => x?.type === 'tun');
  const ebpfOn = ls.some(x => x?.type === 'ebpf' && (() => {
    const r = ebpfRoles(x); return r.localOn || r.sharedOn;
  })());
  if (tunOn && ebpfOn) return 'tun/ebpf';
  return tunOn ? 'tun' : ebpfOn ? 'ebpf' : '无';
}
// Tproxy 是否「真的在接管」。后端 status 里有两处相关字段：
//   tproxy        : 模块设置项（"true" / "false"），只表示用户打开了开关
//   tproxy_state  : 运行态短串 off | standby | pending | on:port=… | holding:port=…
// 只看设置项会把「开了但规则还没装上」（standby/pending）也算成已接管；
// 只看短串又会在热缓存里短暂回落成旧值。两个一起判才准：
//   开启 → 设置项为 true 且短串已到 on:/holding:；
//   关闭 → 设置项不是 true，或短串明确是 off。
// （这段判据原先内联在 Tproxy 开关的轮询里，主页「接管方式」要用同一套，抽出来共用。）
function tproxyReached(want, st) {
  const stn = st || state.status || {};
  const s = String(stn.tproxy_state || '');
  if (want) return stn.tproxy === 'true' && (/^on:/.test(s) || /^holding:/.test(s));
  return stn.tproxy !== 'true' || s === 'off';
}

function proxyModeLabel(st) {
  // clearDirty runs after writing, before restart ACK: old status must not undo the pending choice.
  if (proxyModeBusy && proxyModeTarget) return proxyModeTarget;
  const on = v => v === true || v === 'true' || v === 1 || v === '1';
  if (state.dirty && !state.cfgError) {
    const draft = configuredProxyModeLabel(state.cfg);
    // TProxy is a module setting, not a YAML listener. An unrelated draft edit
    // must not erase that selection when neither TUN nor eBPF was requested.
    return draft === '无' && (on(st?.tproxy) || st?.proxy_mode === 'tproxy') ? 'tproxy' : draft;
  }
  if (['tun', 'ebpf', 'tproxy', 'none'].includes(st?.proxy_mode)) return st.proxy_mode === 'none' ? '无' : st.proxy_mode;
  // TUN / eBPF 是 YAML 入站，Tproxy 是模块级 iptables 接管，两者互斥。
  // 若 YAML 侧没有 tun/ebpf，而 Tproxy 确实在接管，就应选中 Tproxy ——
  // 老写法只看 st.tproxy（模块设置项），开了但规则未就绪时也会误判成已接管。
  const cfgMode = configuredProxyModeLabel(state.cfg);
  if (cfgMode !== '无') return cfgMode;
  if (tproxyReached(true, st)) return 'tproxy';
  return cfgMode;
}
// 主页「代理模式」卡的按钮态必须随时可从当前护栏重算：
// 卡片是在某一次渲染时按当时的 svcBusy / serviceRestartBusy / serviceRestartChain /
// state.saveBusy 算出 disabled 的，而这些标志位可能在「别处」（入站页启用 TUN/eBPF →
// 保存 → 重启）被置起，随后又在一次不触发状态签名变化的收尾里清除。此时页面里留着
// 一批 disabled 的按钮，点上去连 click 都不会派发 —— 用户看到的就是「点了没有任何反应」。
// 所以：① 只有本卡自己的切换在途（proxyModeBusy）才禁用，其它在途一律允许点击并给出
// 明确提示；② 任何护栏释放时（mihomo-service-idle、草稿变更、重启收尾）都重算一次。
function dashboardProxyModeBlocked() {
  return proxyModeBusy || svcBusy || serviceRestartBusy || serviceRestartChain || state.saveBusy;
}
// 具体到「卡在哪一步」的提示文案：分不清原因的「请稍候」等于没说。
function dashboardProxyModeGuardMessage() {
  if (proxyModeBusy) return '正在切换接管方式，请稍候';
  if (state.saveBusy) return '正在保存配置，完成后再切换代理模式';
  if (serviceRestartBusy || serviceRestartChain) return '服务正在重启，完成后再切换代理模式';
  if (svcBusy) return '服务启停进行中，完成后再切换代理模式';
  return '';
}
function syncDashboardProxyModeButtons() {
  document.querySelectorAll('#page-dashboard [data-proxy-mode]').forEach(button => {
    button.disabled = !!proxyModeBusy;
    button.setAttribute('aria-busy', String(!!proxyModeBusy));
    // 其它在途只做视觉弱化，不禁用：点了会走护栏 toast，不再出现「静默无反应」。
    button.classList.toggle('busy-blocked', !proxyModeBusy && !!dashboardProxyModeBlocked());
  });
}
function syncDashboardRunModeSelection() {
  // Keep the hidden dashboard's old selection as the animation origin. When the user returns,
  // the hot-page sync (or a rebuild) can then glide from the previous item to the new one.
  if (current !== 'page-dashboard') return;
  const mode = String(state.status?.mode || state.cfg?.mode || 'rule').toLowerCase();
  const card = document.querySelector('#page-dashboard .dashboard-mode-card');
  if (!card) return;
  card.querySelectorAll('[data-run-mode]').forEach(button => {
    const selected = button.dataset.runMode === mode;
    button.classList.toggle('on', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  const seg = card.querySelector('.mr .seg.has-ind');
  if (seg) segSync(seg);
}
window.addEventListener('mihomo-mode-changed', () => {
  if (current !== 'page-dashboard') return;
  syncDashboardRunModeSelection();
  paintDashboardProxyModeSelection();
});
window.addEventListener('mihomo-mode-applied', clickDashboardEgressRefreshButton);
function paintDashboardProxyModeSelection() {
  if (current !== 'page-dashboard') return;
  syncDashboardRunModeSelection();
  const switching = proxyModeBusy && !!proxyModeTarget;
  const selected = proxyModeLabel(state.status);
  syncDashboardProxyModeButtons();
  document.querySelectorAll('#page-dashboard [data-proxy-mode]').forEach(button => {
    const on = button.dataset.proxyMode === selected;
    button.classList.toggle('on', on); button.setAttribute('aria-pressed', String(on));
  });
  // segSync is key-based: it moves the indicator only when selected-button geometry changes.
  // Keep its normal shared transition; repeated status/config paints with the same target are no-ops.
  document.querySelectorAll('#page-dashboard .dashboard-mode-card .seg.has-ind').forEach(segSync);
  document.querySelectorAll('#page-dashboard [data-proxy-mode-draft]').forEach(label => {
    label.hidden = !state.dirty && !switching;
    label.textContent = switching ? '切换中…' : '草稿 · 未应用';
  });
}
function finishSettingsTproxyModePending() {
  if (!settingsTproxyModePending) return;
  settingsTproxyModePending = false;
  proxyModeBusy = false;
  proxyModeTarget = null;
  paintDashboardProxyModeSelection();
}
onConfigDraftChange(paintDashboardProxyModeSelection);
window.addEventListener('mihomo-service-idle', () => {
  paintDashboardProxyModeSelection();
  void connectionModeTracker.refresh({ force: true });
});

async function switchDashboardProxyMode(mode) {
  if (!['tun', 'ebpf', 'tproxy'].includes(mode)) return false;
  // 被护栏挡下时必须说清「为什么」，绝不静默 return：入站页启用 TUN/eBPF 会留下
  // 保存/重启链，用户随后回主页点其它模式，以前只会得到一句笼统的「请稍候」，
  // 慢设备上看起来就跟没反应一样。
  const blocked = dashboardProxyModeGuardMessage();
  if (blocked) { uiToast(blocked, 2800); return false; }
  let token;
  try {
    // 捕获快照会 flush 焦点里的输入框；任何一处抛异常都不能让点击静默失效。
    token = captureServiceConfigToken();
  } catch (e) {
    uiToast('代理模式切换失败：' + ((e && e.message) || e) + '；可先保存或放弃未保存的配置再试', 4600);
    return false;
  }
  if (token.dirty || token.pending || state.cfgError) {
    uiToast('请先保存或放弃未保存的配置，再切换代理模式', 3800); return false;
  }
  if (mode === 'ebpf' && state.status?.core === 'official') {
    uiToast('官方内核不支持 eBPF，请先切换到 jieluojun 或 liuran001 内核', 3800); return false;
  }
  if (proxyModeLabel(state.status) === mode && state.status?.running) {
    uiToast('当前已是 ' + ({ tun: 'TUN', ebpf: 'eBPF', tproxy: 'Tproxy' }[mode]) + ' 模式', 1600); return true;
  }
  if (DEMO) { uiToast('演示模式无法切换设备代理方式'); return false; }
  proxyModeTarget = mode;
  proxyModeBusy = true;
  serviceRestartChain = true;
  // 护栏置起之后的每一步都放在 try 里：以前首帧重绘在 try 之外，一旦它抛异常，
  // proxyModeBusy / serviceRestartChain 就永远停在 true —— 主页所有代理模式、
  // 运行模式、重启服务的点击从此全被挡住，只能重进面板，看起来就是「点了没反应」。
  try {
    setSaveBarSuppressed(true);
    syncServiceRestartButtons();
    // The dashboard cards stay mounted during the mode operation; rebuilding the whole page
    // recreates both sliding indicators and makes unrelated run-mode selection flash too.
    paintDashboardProxyModeSelection();
    if (mode !== 'tproxy') {
      if (!setEbpfEnabled(mode === 'ebpf', { bothRoles: mode === 'ebpf' })
        || !setTunListenerEnabled(mode === 'tun')
        || set(state.cfg, 'tun.enable', mode === 'tun') === false) {
        uiToast('代理配置未能准备，已保留草稿，请检查配置编辑', 4200); return false;
      }
    }
    requestTransparentModeOnSave(mode);
    beginOpToast();
    uiToast('正在切换为 ' + ({ tun: 'TUN', ebpf: 'eBPF', tproxy: 'Tproxy' }[mode]) + '…', 2200);
    // 切换必重启内核：完成提示押到「新核确认、时长归零」那一帧，和 00:00 同屏出现。
    const modeMsg = '✅ 代理模式已切换为 ' + ({ tun: 'TUN', ebpf: 'eBPF', tproxy: 'Tproxy' }[mode]);
    armUpToast(modeMsg);
    const ok = await saveConfig({ silent: true, restart: true, requireRestartSuccess: true });
    if (!ok) dropPendingUpToast();
    return !!ok;
  } catch (e) {
    dropPendingUpToast();
    uiToast('代理模式切换失败：' + (e?.message || String(e)), 5000);
    return false;
  } finally {
    proxyModeBusy = false;
    proxyModeTarget = null;
    serviceRestartChain = false;
    setSaveBarSuppressed(false);
    syncServiceRestartButtons();
    paintDashboardProxyModeSelection();
  }
}

function dashboardProxyModeCard(st) {
  const switching = proxyModeBusy && !!proxyModeTarget;
  const box = card();
  box.append(h('div', { class: 'card-head' }, h('h3', { text: '代理模式' }),
    h('span', { class: 'badge b', text: switching ? '切换中…' : '草稿 · 未应用', hidden: !state.dirty && !switching, dataset: { proxyModeDraft: '1' } })));
  const selected = proxyModeLabel(st);
  const blockedNow = !proxyModeBusy && !!dashboardProxyModeBlocked();
  const buttons = [['tun', 'TUN'], ['ebpf', 'eBPF'], ['tproxy', 'Tproxy']].map(([value, label]) => {
    const button = h('button', { type: 'button', text: label,
      class: (selected === value ? 'on' : '') + (blockedNow ? ' busy-blocked' : ''),
      style: 'flex:1',
      // 只有本卡的切换在途才禁用：其它在途（保存/重启）允许点击，由护栏给出具体提示，
      // 避免出现「按钮看着能点、点了什么都没有」的死区。
      disabled: !!proxyModeBusy, 'aria-pressed': String(selected === value),
      'aria-busy': String(proxyModeBusy), dataset: { proxyMode: value } });
    button.addEventListener('click', () => switchDashboardProxyMode(value));
    return button;
  });
  box.append(h('div', { class: 'seg has-ind', style: 'width:100%;display:flex' }, h('i', { 'aria-hidden': 'true' }), buttons));
  return box;
}

// 内核总开关：启停 mihomo 内核（无守护进程，不会自动拉起或停止）。
// 主页的圆形总开关（blob-sw）与旧版 switchCtl 共用这一段：一个动作两处入口，
// 逻辑（在途保护、乐观渲染、快照补位、静默窗、收尾校正）一个字都不分叉——
// 否则「圆钮和列表开关行为不一致」这种事迟早出现。
// 调用方负责在调用前做护栏检查与回弹（圆钮不需要回弹，它没有勾选态可回弹）。
async function doToggleCore(v, el) {
  if (svcBusy || serviceRestartBusy || serviceRestartChain || state.saveBusy) { uiToast('操作正在进行，请稍候', 2200); return; }   // 在途再点：直接挡掉，不排队
  if (v && !state.status?.[currentCoreKey() + '_exists']) {
    uiToast('请先到「工具 → 内核」下载内核', 3000); renderDashboardKeepingScroll(el); return;
  }
  // 先给出反馈；启停命令一次往返把状态 JSON 一并带回（start-json / stop-json），
  // 不再串行补发 status —— 总开关从按下到界面翻转只剩内核真正启停的时间。
  uiToast(v ? '正在启动内核…' : '正在停止内核…', 1800);
  beginOpToast();
  svcBusy = true;
  // ★启停在途保护（与重启 cue 同一套）：作废在途旧回包 + 开静默窗 + 记乐观
  //   目标态。空窗里旧状态/未起核回包与目标矛盾一律不收（gapReject），状态
  //   卡片稳定停在目标面不再横跳；只有 start-json/stop-json 带回的权威结果
  //   （action_rc）才翻面校正。
  statusEpoch++;
  opTargetRunning = v ? 1 : 0;
  restartQuietUntil = Date.now() + 20000;
  try {
    // ★即时渲染：按下的瞬间就把服务状态翻到目标值并整卡重绘——运行状态、
    //   说明文案、徽章同步响应，不再干等启停命令返回（实机启停 1~2 秒里界面
    //   一直挂着旧状态，看起来像「面板慢」，其实动作早就完成了）。命令返回后
    //   再用带回的权威状态校正；失败会自动翻回并 toast 原因（refreshStatus 内）。
    if (state.status) {
      state.status.running = v ? 1 : 0;
      if (!v) {
        state.status.pid = '';   // 停止：pid/时长立即回空态
        state.status.uptime = '';
        state.status.uptime_sec = 0;
        upStartMs = null; upPid = null;   // 停止＝本次计时结束，显示「—」
      }
      renderDashboardKeepingScroll(el);
    }
    // 启停即时联动代理页：旧运行缓存整体作废。停止后代理组立即消失
    // （不再拿停核后的 /proxies 失败去保旧列表）；启动成功后再补一次
    // 失效，把新内核的代理组立即拉上屏。
    if (v) markCoreStarting();   // 启动宽限：代理页在控制器就绪前静默等待，不弹红字
    invalidateProxyData();
    // ★快照补位（仅启动）：并发一路轻量 res 探测，内核一活就把 pid/运行时长/
    //  资源徽标立即上屏（详见 quickResPaint），不干等 start-json 整条返回。
    const quick = v ? quickResPaint(el) : Promise.resolve();
    const configToken = v ? captureServiceConfigToken() : null;
    const actionStarted = performance.now();
    const r = await cmdline(v ? 'start-json' : 'stop-json', { timeout: 75000 });
    const ack = parseJsonLoose(r && r.stdout);
    if (v) applyServiceConfigSnapshot(ack, configToken);
    uiLog('debug', '服务操作耗时', { action: v ? 'start' : 'stop', roundtrip_ms: Math.round(performance.now() - actionStarted), backend_ms: ack?.action_elapsed_ms });
    const failed = !!(r && r.stdout && /"action_rc"\s*:\s*[1-9]/.test(r.stdout));
    if (!failed) clickDashboardEgressRefreshButton();
    await refreshStatus(false, false, r);
    quick.catch(() => {});   // 补位循环自行退出；异常不外抛
    // 结果通知：成功明确告知（失败时 refreshStatus 已按 action_msg toast 原因，不重复）
    if (!failed && !!state.status?.running === !!v) {
      toastDoneFallback(v ? '已开启，内核运行中' : '已关闭，内核已停止', 2200);
    }
    // 启动成功：内核刚就绪，补拉一次最新数据（延迟历史/选中项/可用性）。
    // 用软刷新原地换内容——不清缓存、不重挂骨架，代理页不再「过一会整页刷新一次」。
    // 若此刻还没有任何数据（首次拉取失败挂着错误态），loadProxyData 成功后同样原地替换。
    if (!failed && v) refreshProxyDataSoft(true);
  } catch (e) {
    // 命令桥/网络层异常（此前静默冒泡，用户看不到任何结果）。
    // 命令没发出去就没人带回权威结果：立刻放行心跳把真状态拉回来，别让
    // 乐观面多挂 2.5 秒静默窗。
    opTargetRunning = null;
    restartQuietUntil = 0;
    uiToast((v ? '启动失败：' : '停止失败：') + (e?.message || String(e)), 5000);
    refreshStatus(false, false).catch(() => {});
  } finally {
    svcBusy = false;
    // 权威结果已经 refreshStatus 落面：清目标、静默窗收短到 2.5s，让心跳把
    // 延迟/资源照常对齐；失败翻回也走同一条收尾。
    opTargetRunning = null;
    restartQuietUntil = Math.min(restartQuietUntil, Date.now() + 2500);
    renderDashboardKeepingScroll(el);
  }
}

// Dashboard subtitle shows the kernel version in the same plain text style as the runtime label.
function syncDashboardSubtitle(coreName, version) {
  const subtitle = document.getElementById('pageSubtitle');
  if (!subtitle || current !== 'page-dashboard') return;
  clearEl(subtitle);
  subtitle.append(document.createTextNode('内核运行状态'));
  if (!version) { subtitle.title = ''; return; }
  subtitle.title = version;
  subtitle.append(document.createTextNode(' · '), h('button', {
    type: 'button', class: 'subtitle-core-version',
    text: compactCoreVersion(version) || '版本未知',
    title: version,
    'aria-label': '查看完整内核版本信息',
    onclick: () => showFullCoreVersion(coreName, version),
  }));
}

// Keep the subtitle compact; the full backend version is available by tapping it.
function compactCoreVersion(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim()
    .replace(/^(?:mihomo(?:\s+meta)?|clash(?:[ .-]meta)?)\s*/i, '')
    .replace(/^version[:=\s]+/i, '');
  const version = text.split(' ')[0] || '';
  if (/^(?:android|linux|darwin|windows|freebsd|with)$/i.test(version)) return '';
  return version.length > 48 ? version.slice(0, 45) + '…' : version;
}

function showFullCoreVersion(source, version) {
  const close = openSheet('内核版本', h('pre', {
    class: 'logbox', style: 'max-height:45vh;margin:0;white-space:pre-wrap',
    text: source + '\n' + version,
  }));
  setSheetFooter(h('button', { class: 'btn block', text: '关闭', onclick: close }));
}

// 运行态「液体波浪圆」路径 —— 与新 UI 原型逐点一致的花形。
//
// ★ 形状公式（拟合原型验证，最大误差 0.006px）：
//     极坐标 r(θ) = 39.4 + 7.2 × (1 + cos(10θ)) / 2
//   18 个尖角（θ 每 36° 一个 r=46.6），相邻尖角之间向内凹陷到 r=39.4。
//   **不是** 18 个凸起的花瓣：那样每瓣都朝外鼓，整体读作一个圆；
//   这里的观感是「尖角 + 内凹弧」的徽章，正是原型里那枚锯齿花形。
//
// ★ 必须用密集折线而不是平滑贝塞尔：
//   早期用 Catmull-Rom 把 18 个采样点转成三次贝塞尔，曲线把尖角全摸圆了，
//   渲染出来就是一块圆角方块（与原型对比图里最明显的差异）。
//   相邻点间隔 2°（~1.4px），视觉上已平滑，但尖角得以保留。
//
// 点数固定为 180（半度一步取整为 2°，整圈 360°/2°），在模块加载时算一次。
const WAVE_PATH = (() => {
  const N = 180, R_MIN = 39.4, R_MAX = 46.6, LOBES = 10;
  const pt = (i) => {
    const th = (i / N) * Math.PI * 2;
    const r = R_MIN + (R_MAX - R_MIN) * (1 + Math.cos(LOBES * th)) / 2;
    return `${(50 + r * Math.cos(th)).toFixed(2)},${(50 + r * Math.sin(th)).toFixed(2)}`;
  };
  let d = `M${pt(0)}`;
  for (let i = 1; i < N; i++) d += ` L${pt(i)}`;
  return d + 'Z';
})();

// 当前内核的键与显示名。后端 status.core 只会是 official / jieluojun / liuran001
// （空值兜底为 liuran001，与脚本 core_path 的选择逻辑一致）。
// 早先工具页入口卡把键拼成了 'jueluojun'（少个 i），于是永远落到 liuran001 分支：
// 真机上跑着 jieluojun 内核，卡片却写「liuran001 · 已安装 1 个本地版本」。
// 抽成一处，主页状态卡与工具页入口卡共用，避免再各写一份字符串表。
const CORE_LABELS = { official: 'MetaCubeX 官方', jieluojun: 'jieluojun', liuran001: 'liuran001' };
function currentCoreKey(st) {
  const c = (st || state.status || {}).core;
  return c === 'official' || c === 'jieluojun' ? c : 'liuran001';
}
function currentCoreName(st) {
  return CORE_LABELS[currentCoreKey(st)];
}

function renderDashboard(el) {
  // Config edits and status polling normally rebuild the dashboard. During takeover switching
  // or a service restart, rebuilding recreates both segmented controls and replays their spring
  // on every intermediate update. Retain the mounted controls until the operation settles.
  if ((proxyModeBusy || serviceRestartBusy || serviceRestartChain) && el.childElementCount) {
    paintDashboardProxyModeSelection();
    return;
  }
  // Keep the existing mode card connected while rebuilding its siblings. Detaching and
  // reattaching cancels CSS transitions in some WebViews, even when the indicator geometry
  // and selected value are updated correctly.
  const preservedModeCard = state.status ? el.querySelector('.dashboard-mode-card') : null;
  if (preservedModeCard) {
    [...el.children].forEach(child => { if (child !== preservedModeCard) child.remove(); });
  } else el.innerHTML = '';
  // 状态未回来前直接绘制真实版式（不再显示骨架）：状态字段显示「—」、操作按钮禁用，
  // 数据回来后整卡重建。
  const loading = !state.status && !state.statusErr;
  const st = state.status || {};
  if (!state.status && state.statusErr) {
    // 多半不是「模块没装」，而是没连上设备上的面板服务（服务未起 / 令牌被拒），
    // 重刷模块之前先试试重载页面，服务看门狗通常已经把它拉起来了。
    el.append(note('无法与设备上的面板服务通信。请先点「重试」重载页面；若反复不行，在「工具 → 面板服务」里重启服务，或重刷一次模块。', 'danger'));
    // 诊断永远可取回：即使写不进 run/webui.log，这段文字也在界面上，可一键复制
    const diag = state.statusErr || '（本次没有捕获到命令输出，可能是执行桥完全不可用）';
    const diagBox = h('pre', { class: 'logbox', style: 'max-height:180px;margin-top:12px;white-space:pre-wrap;word-break:break-all',
      text: `环境: 面板 HTTP\n${diag}` });
    el.append(diagBox);
    el.append(h('div', { style: 'display:flex;gap:10px;margin-top:10px;flex-wrap:wrap' },
      h('button', { class: 'btn pri', style: 'flex:1 1 120px', text: '重试', onclick: async () => {
        window.location.reload();
      } }),
      h('button', { class: 'btn', style: 'flex:1 1 120px', text: '复制诊断', onclick: async () => {
        await flushUiLogNow();
        const buf = uiLogBuffer();
        await copyText(`【Mihomo Box 诊断】\n环境: 面板 HTTP\n模块: ${state.moduleVersion || '未知'}\nUA: ${navigator.userAgent}\n${diag}\n\n----- 界面日志 -----\n${buf || '(空)'}`);
        uiToast('诊断信息已复制，可直接粘贴反馈');
      } }),
      h('button', { class: 'btn', style: 'flex:1 1 120px', text: '查看界面日志', onclick: () => { navTo('page-tools'); } }),
    ));
    return;
  }

  const live = !!st.running && !!st.pid && st.cpu_dbg !== 'starting';
  // 「启动中」＝已声明在跑、还没拿到存活证据（pid/资源）。不能把 restartUiInFlight()
  // 算进来：启停命令的静默尾窗会被误判成「启动中」——关闭总开关后卡片/开关会卡在
  // 启动态（静默窗内无人重绘就一直挂着）。停止/空闲一律「已停止」。
  const starting = !live && !!st.running;
  const running = live || starting;
  // Reuse only when the old card's run-mode controls have the same running/disabled state;
  // otherwise use the newly wired card so start/stop transitions update clickability.
  const oldRunModeDisabled = preservedModeCard?.querySelector('[data-run-mode]')?.disabled;
  const reuseModeCard = !!(preservedModeCard
    && (preservedModeCard.dataset.loading || '') === (loading ? '1' : '')
    && (oldRunModeDisabled === !running || oldRunModeDisabled === false));
  // 与脚本 core_path 同一套选择：official / jieluojun 之外（含空值）一律按 liuran001
  const coreKey = currentCoreKey(st);
  const coreName = currentCoreName(st);
  const curVer = st.current_ver || st[coreKey + '_ver'] || '';
  const coreInstalled = st[coreKey + '_exists'];
  syncDashboardSubtitle(coreName, curVer);

  // 代理模式统计值：只看「流量从哪条透明接管通道进内核」——聚合当前活跃连接的
  // metadata.type，只保留 Tun / Redir / TProxy / EBPF（见 connection-mode.js；
  // Redir 是 iptables REDIRECT 型接管，与 TUN 同一套栈，界面上并入 TUN 显示）。
  // 不读取模式开关、待应用配置或运行快照；tcp/udp 是 network，不是模式；
  // Inner（内核自身连接）与 Mixed/Socks/HTTP（lo 或局域网回注）都不算接管。
  const modeStatVal = h('div', { class: 'v', text: connectionModeTracker.getLabel(), dataset: { connectionProxyMode: '1' } });

  // ======== 状态卡（#hero）：波浪流背景 + 状态胶囊 + 圆形总开关 + 三枚 chips ========
  // 与旧版差异（版式来源见示范站）：状态从「20px 粗体 + 三格统计」改成
  //   「小胶囊（状态）+ 资源徽章行 + 三枚 chips」，把最大的视觉面积让给圆形总开关；
  // 三格统计（代理模式/运行时长/混合端口）改为底部 chips，运行时长多分一点宽度。
  const hero = h('div', { class: `card hero${running ? '' : ' stopped'}`, id: 'hero' });

  // 背景波浪流：两圈错速的竖向渐变条带，右侧 34% 宽 + 左侧遮罩淡出。
  // 纯装饰，aria-hidden；内核停止时由 .stopped 降到 35% 透明度（不消失，保留质感）。
  hero.append(h('div', { class: 'hero-stream', 'aria-hidden': 'true', html: `
    <svg viewBox="0 0 240 200" preserveAspectRatio="none">
      <defs>
        <linearGradient id="stGrad1" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0A7CFF" stop-opacity="0"/>
          <stop offset="50%" stop-color="#0A7CFF" stop-opacity="0.09"/>
          <stop offset="100%" stop-color="#0A7CFF" stop-opacity="0"/>
        </linearGradient>
        <linearGradient id="stGrad2" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0A7CFF" stop-opacity="0"/>
          <stop offset="50%" stop-color="#0A7CFF" stop-opacity="0.065"/>
          <stop offset="100%" stop-color="#0A7CFF" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <g class="stream-track">
        <path fill="url(#stGrad1)" d="M0,26 Q30,14 60,26 T120,26 T180,26 T240,26 T300,26 T360,26 L360,54 Q330,66 300,54 T240,54 T180,54 T120,54 T60,54 T0,54 Z"/>
        <path fill="url(#stGrad1)" d="M0,114 Q30,102 60,114 T120,114 T180,114 T240,114 T300,114 T360,114 L360,144 Q330,156 300,144 T240,144 T180,144 T120,144 T60,144 T0,144 Z"/>
      </g>
      <g class="stream-track slow">
        <path fill="url(#stGrad2)" d="M0,68 Q30,80 60,68 T120,68 T180,68 T240,68 T300,68 T360,68 L360,98 Q330,86 300,98 T240,98 T180,98 T120,98 T60,98 T0,98 Z"/>
        <path fill="url(#stGrad2)" d="M0,158 Q30,170 60,158 T120,158 T180,158 T240,158 T300,158 T360,158 L360,186 Q330,174 300,186 T240,186 T180,186 T120,186 T60,186 T0,186 Z"/>
      </g>
    </svg>` }));

  // 状态胶囊：运行中（绿）/ 启动中 / 已停止（灰）。含一个会呼吸的小圆点。
  const stPill = h('span', { class: `st-pill${running ? '' : ' off'}` },
    h('span', { class: `dot ${running ? 'on' : 'off'}`, 'aria-hidden': 'true' }),
    h('b', { text: loading ? '—' : (starting ? '启动中' : (running ? '运行中' : '已停止')) }));
  // 资源徽章行：只在拿到 pid 后才有意义（未起核时后端也没有 CPU/内存样本）
  // 资源徽章始终显示标题（与「累计 / 下载 / 上传」一致）：拿不到数据时值为「—」
  const liveRes = running && !!st.pid;
  // 占位徽章不带 data-cpu / data-mem：资源刷新按这些属性改写文字，会把「—」覆盖成「CPU …」
  const plainBd = (text) => h('span', { class: 'bd' }, h('span', { class: 'bd-text', text }));
  const bds = h('div', { class: 'bds' },
    liveRes ? h('span', { class: 'bd' }, h('span', { class: 'bd-text', text: 'PID ' + st.pid })) : plainBd('PID —'),
    liveRes ? resBadge('cpu', st) : plainBd('CPU —'),
    liveRes ? resBadge('mem', st) : plainBd('MEM —'));


  // 圆形总开关（液体波）：静止时是实心圆，开启时换成波浪圆并持续慢转。
  // 开关与「总开关」语义一致：直接启停 mihomo 内核（无守护进程，不会自动拉起/停止）。
  // 关闭态仍然可点（灰圆），点即启动——不再需要先找到别处的开关。
  const blobBtn = h('button', {
    type: 'button', class: `blob-sw${running ? ' on' : ' off'}`,
    disabled: loading,
    'aria-label': running ? '关闭内核' : '启动内核',
    'aria-pressed': String(running),
  },
    h('div', { class: 'shape-box', 'aria-hidden': 'true', html: `
      <svg class="bg-svg" viewBox="0 0 100 100">
        <circle class="circle-path" cx="50" cy="50" r="44"/>
        <path class="wave-path" d="__WAVE__"/>
      </svg>` }),
    h('span', { class: 'ic', 'aria-hidden': 'true', html: running
      // 运行中：双竖线（暂停语义）；停止：播放三角
      ? '<svg viewBox="0 0 24 24"><rect x="6.5" y="5" width="3.8" height="14" rx="1.6"/><rect x="13.7" y="5" width="3.8" height="14" rx="1.6"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M8.5 5.6a1.4 1.4 0 0 1 2.1-1.2l8.2 5.4a1.4 1.4 0 0 1 0 2.4l-8.2 5.4a1.4 1.4 0 0 1-2.1-1.2z"/></svg>' }));
  blobBtn.querySelector('.wave-path').setAttribute('d', WAVE_PATH);

  // 点击 = 走与旧版总开关完全相同的启停流程（把 checked 语义换成目标值 v）。
  // 这里只接管「按下」：真正启停成功后 renderDashboard 会重建整卡，按钮状态随之刷新。
  blobBtn.addEventListener('click', () => {
    if (loading) return;
    if (svcBusy || serviceRestartBusy || serviceRestartChain || state.saveBusy) {
      uiToast(dashboardProxyModeGuardMessage() || '操作正在进行，请稍候', 2600); return;
    }
    const v = !running;
    if (v && !coreInstalled) { uiToast('请先到「工具 → 内核」下载内核', 3000); return; }
    void doToggleCore(v, el);
  });

  hero.append(h('div', { class: 'hero-top' },
    h('div', { class: 'hero-info' }, h('div', {}, stPill), bds),
    blobBtn,
  ));

  // ======== 国内 / 国外出口 IP 信息卡 ========
  const exitIpCard = h('div', { class: 'card std-h egress-ip-card' });
  {
    const cachedPair = lastEgress;
    const makeRow = (key, label) => {
      const info = cachedPair && cachedPair[key];
      return h('div', { class: 'egress-row', dataset: { egress: key } },
        h('div', { class: 'egress-ip-line' }, h('span', { class: 'egress-label', text: label })),
        h('div', { class: 'egress-detail-line' },
          marqueeText(info ? formatEgressDetail(info) : '正在获取…', 'egress-detail' + (!info ? ' pending' : ''))));
    };
    const hideIpBtn = h('button', { type: 'button', class: 'egress-action egress-hide-ip', 'aria-label': '隐藏 IP', title: '隐藏 IP',
      html: '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/><path class="eye-slash" d="m4 4 16 16"/></svg>' });
    hideIpBtn.addEventListener('click', () => {
      egressHideIp = !egressHideIp;
      saveState('dashboard-egress-hide-ip', egressHideIp);
      syncEgressHideButton();
      if (lastEgress) paintDashboardEgress(lastEgress);
    });
    const rf = h('button', { type: 'button', class: 'egress-action rf', 'aria-label': '刷新国内和国外出口 IP', title: '刷新出口 IP',
      html: '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5"/></svg>' });
    rf.addEventListener('click', async () => {
      if (DEMO) { uiToast('演示模式无法读取出口 IP', 2600); return; }
      rf.disabled = true; rf.classList.add('spin');
      try {
        const ok = await refreshDashboardEgress(true);
        const errors = ['domestic', 'foreign']
          .filter(key => lastEgress?.[key]?.error)
          .map(key => `${key === 'domestic' ? '国内' : '国外'}：${lastEgress[key].error}`)
          .join('；');
        if (!ok) uiLog('warn', '出口 IP 查询失败', { domestic: lastEgress?.domestic?.error, foreign: lastEgress?.foreign?.error });
        uiToast(ok ? '出口 IP 已刷新' : `获取出口 IP 失败${errors ? '：' + errors : ''}`, ok ? 1800 : 5000);
      } finally {
        rf.disabled = false; rf.classList.remove('spin');
        if (egressRefreshQueued) setTimeout(clickDashboardEgressRefreshButton, 0);
      }
    });
    exitIpCard.append(h('div', { class: 'egress-layout' },
      h('div', { class: 'egress-rows' }, makeRow('domestic', '国内出口'), makeRow('foreign', '国外出口')),
      h('div', { class: 'egress-actions' }, hideIpBtn, rf)));
    syncEgressHideButton();
    exitIpCard.querySelectorAll('.egress-detail').forEach(observeMarqueeText);
  }

  // ======== 实时流量卡（.lead 版式 + sparkline）========
  // 数值来自设备侧 `net-speed`（/proc/net/dev 差分），与主页心跳同频刷新（见 paintNetSpeed）。
  // sparkline 保留最近 24 个采样点，画成面积 + 折线（与示范站同款）。内核未运行时
  // 不给假波形：数字与曲线一起停住，并在标签上说明。
  const trafficCard = h('div', { class: 'card std-h' });
  {
    const dnEl = h('b', { text: '0.00' });
    const upEl = h('b', { text: '0.0' });
    // 标签值直接建成元素引用（不用 index 去猜）：三个 tag 的文本各自由 paint 写入。
    const tagTotal = h('span', { class: 'tag', text: '累计 —' });
    const tagDown = h('span', { class: 'tag', text: '下载 —' });
    const tagUp = h('span', { class: 'tag', text: '上传 —' });
    const tagConns = h('button', { type: 'button', class: 'tag traffic-connections', text: '连接 —', onclick: () => { void openDashboardConnections(); } });
    const tags = h('div', { class: 'tags' }, tagTotal, tagDown, tagUp);
    const svg = h('div', { class: 'sv', 'aria-hidden': 'true', html:
      '<svg viewBox="0 0 100 36" preserveAspectRatio="none">'
      + '<defs><linearGradient id="sparkGrad" x1="0" y1="0" x2="0" y2="1">'
      + '<stop offset="0" stop-color="#0A7CFF" stop-opacity=".35"/>'
      + '<stop offset="1" stop-color="#0A7CFF" stop-opacity="0"/>'
      + '</linearGradient></defs>'
      + '<path class="spark-area" fill="url(#sparkGrad)"/>'
      + '<path class="spark-line" fill="none" stroke="#0A7CFF" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>'
      + '</svg>' });
    trafficCard.append(h('div', { class: 'lead' },
      h('div', { class: 'm' },
        h('div', { class: 'traffic-title-row' },
          h('div', { class: 'k', text: '实时流量' }), tagConns),
        h('div', { class: 'spd' },
          h('span', { class: 'dn' }, dnEl, 'B/s'),
          h('span', {}, upEl, 'B/s'),
          svg),
        tags)));
    // 把最新读数画上去（初始用缓存值，避免重绘后曲线闪空）。
    // trafficRefs 是模块级的「当前页引用」，重绘时整体换掉：旧卡的 DOM 已被替换，
    // 定时器下一拍自然写新卡，不需要做解绑（isConnected 兜底）。
    trafficRefs = { dnEl, upEl, tagTotal, tagDown, tagUp, tagConns, svg };
    paintTrafficCard(trafficRefs);
    // 不进主页也先把采样环挂起来（内部按 current/可见性自行让路）；内核未运行时不采样。
    if (running) startNetLoop(); else stopNetLoop();
  }

  // 三枚 chips：运行时长 / 混合端口 / 代理模式（原「三格统计」的字段，一个不少）
  hero.append(h('div', { class: 'chips' },
    h('div', { class: 'chip chip-uptime' },
      h('div', { class: 'k', text: '运行时长' }),
      h('div', { class: 'v marquee', dataset: { uptime: '1' } },
        h('span', { class: 'marquee-text', text: currentUptimeText() }))),
    h('div', { class: 'chip' },
      h('div', { class: 'k', text: '混合端口' }),
      h('div', { class: 'v', text: String(st.mixed_port || state.cfg['mixed-port'] || '—') })),
    h('div', { class: 'chip' },
      h('div', { class: 'k', text: '代理模式' }),
      modeStatVal),
  ));

  // 统计卡渲染完立即填一次运行时长与 CPU/内存（后续由 1 秒心跳 + 5 秒状态心跳接管）
  requestAnimationFrame(() => { paintUptime(); paintResources(); });
  // 统计卡渲染完立即填一次运行时长与 CPU/内存（后续由 1 秒心跳 + 5 秒状态心跳接管）
  requestAnimationFrame(() => { paintUptime(); paintResources(); });

  // ------- 模式卡：一行运行模式 + 一行接管方式（同一张卡，.mr 行版式）-------
  // 旧版是两张独立卡片，各自带卡头标题；新 UI 把「同一类开关」并到一张卡的 .mr 行里，
  // 标签在左（58px 定宽）、分段控件占满剩余宽度。字段与交互逻辑完全沿用旧版：
  // 运行模式走控制器 API（PATCH /configs），接管方式走配置草稿 + 重启。
  const modeCard = card();
  modeCard.classList.add('dashboard-mode-card');
  modeCard.dataset.loading = loading ? '1' : '';
  const modes = [['rule', '规则'], ['global', '全局'], ['direct', '直连']];
  // 内核运行时 st.mode 是 status 从 API 回读的实时值；回读不可用时用本会话的切换记忆兜底
  let curMode = loading ? '' : (st.mode || state.cfg.mode || 'rule');
  if (running && modeOverride && String(modeOverride.pid) === String(st.pid)) curMode = modeOverride.mode;
  const doSwitchMode = async (v, b) => {
    // 主页常驻时，代理页也可能切换运行模式；闭包里的 curMode 会过期，
    // 每次点击都以共享运行态为准，避免已切换后点旧选项被误判为「当前模式」。
    const activeMode = String(state.status?.mode || state.cfg?.mode || curMode || 'rule').toLowerCase();
    curMode = activeMode;
    // v === activeMode 是「点当前模式」：无动作也不提示。
    if (v === activeMode) return;
    if (modeBusy || state.saveBusy || serviceRestartBusy || serviceRestartChain || svcBusy || proxyModeBusy) {
      uiToast(dashboardProxyModeGuardMessage() || '模式切换正在进行，请稍候', 2800); return;
    }
    modeBusy = true;
    let id = ++modeRequestId;
    b.setAttribute('aria-busy', 'true');
    // ★即时反馈：按下就翻按钮与本地模式记忆（不等 PATCH 往返——往返要过控制器 API，
    //  慢设备上秒级），失败整组翻回并提示；成功后的回读（getConfigs）照常校正。
    const prevMode = curMode;
    const requestPid = String(state.status?.pid || st.pid || '');
    curMode = v;
    modeBtns.forEach((button, i) => button.classList.toggle('on', modes[i][0] === v));
    segSync(modeSeg);
    modeOverride = { pid: requestPid, mode: v };
    if (state.status) state.status.mode = v;
    if (typeof window !== 'undefined') window.dispatchEvent(new window.Event('mihomo-mode-changed'));
    lastStatusSig = statusSig(state.status);
    try {
      // zashboard: PATCH /configs, acknowledge first, then refresh runtime config.
      await patchMode(v);
      id = ++modeRequestId;
      // 首屏快照（run/boot_data.json，内嵌整份 status）里还是旧 mode：作废即可。
      // 这里特别不能用 live-refresh —— 它会整份重算 status（API 回读 + iptables
      // 状态检查），慢设备上一次就要 1 秒多；切模式这么高频的操作每次白付一个
      // 重进程，还会和状态轮询抢 CPU，主页反而更卡。一条 fire-and-forget 的 rm
      // 就够，而且不等它返回。
      // 走执行桥时脚本已经在同一次调用里顺手作废了（见 mihomo-api.js 的 MH_API_MODE）。
      const viaBridge = controller.transport === 'bridge';
      if (!viaBridge) shell(`rm -f "${RUNDIR}/boot_data.json"`).catch(() => {});
      // 回读校正：直连 HTTP 时很便宜（本机一次往返），照旧做；走执行桥时再回读
      // 就是又一整个 shell 进程，而状态轮询本来就会带回权威 mode，跳过即可。
      if (viaBridge) return;
      getConfigs().then(config => {
        if (id !== modeRequestId || !config?.mode || String(state.status?.pid || '') !== requestPid) return;
        curMode = config.mode;
        modeOverride = { pid: requestPid, mode: config.mode };
        const changedMode = state.status?.mode !== config.mode;
        if (state.status) state.status.mode = config.mode;
        if (changedMode && typeof window !== 'undefined') window.dispatchEvent(new window.Event('mihomo-mode-changed'));
        modeBtns.forEach((button, i) => button.classList.toggle('on', modes[i][0] === config.mode));
        segSync(modeSeg);
        lastStatusSig = statusSig(state.status);
      }).catch(e => { if (id === modeRequestId) uiToast('模式已提交，回读失败：' + e.message, 3000); });
    } catch (e) {
      // 失败：整组翻回上一个模式，本地记忆一并回滚
      curMode = prevMode;
      modeBtns.forEach((button, i) => button.classList.toggle('on', modes[i][0] === prevMode));
      segSync(modeSeg);
      modeOverride = null;
      if (state.status) state.status.mode = prevMode;
      lastStatusSig = statusSig(state.status);
      uiToast('模式切换失败：' + e.message, 3000);
    } finally {
      b.removeAttribute('aria-busy');
      modeBusy = false;
    }
  };
  const modeBtns = modes.map(([v, l]) => {
    const b = h('button', { text: l, class: v === curMode ? 'on' : '', style: 'flex:1', dataset: { runMode: v } });
    if (!running) { b.disabled = true; b.style.opacity = '.45'; return b; }
    // 正常点击切换：只挂 click，不再用 pointerdown 抢发——横向滑动扫过分段按钮时
    // pointerdown 会在手指落下的那一刻就触发切换，扫一眼就误改运行模式。
    b.addEventListener('click', () => doSwitchMode(v, b));
    return b;
  });
  const modeSeg = h('div', { class: 'seg has-ind', style: 'width:100%;display:flex' }, h('i', { 'aria-hidden': 'true' }), modeBtns);
  modeCard.append(h('div', { class: 'mr' }, marqueeText('运行模式', 'mr-label'), modeSeg));
  // 接管方式行（TUN / eBPF / Tproxy）沿用 dashboardProxyModeCard 的完整逻辑
  // （护栏提示、草稿标记、切换中禁用、重启链路），这里只把它的卡壳换成 .mr 行。
  const pmCard = dashboardProxyModeCard(st);
  const pmSeg = pmCard.querySelector('.seg');
  // 加载中（状态未回来）：接管方式按钮同样禁用，避免在没有真实状态时写配置
  if (loading) pmSeg.querySelectorAll('button').forEach(b => { b.disabled = true; });
  modeCard.append(h('div', { class: 'mr' }, marqueeText('接管方式', 'mr-label'), pmSeg));
  // 标签放不下（字体调大）时走滚动文字，不换行；量宽与重量沿用通用 marquee 逻辑
  modeCard.querySelectorAll('.mr-label').forEach(observeMarqueeText);
  // 接管方式分段控件挂载后才量得到真实宽度 → 双 rAF 对齐滑块。
  // 运行模式恢复主线的按钮自身高亮，不再使用滑块指示器，避免状态刷新时指示器往返动画。
  const syncSegs = () => { segSync(modeSeg); segSync(pmSeg); };
  if (reuseModeCard) {
    // Insert rebuilt siblings before the still-connected mode card; its indicator retains
    // the old computed transform until the fresh runtime state is applied below.
    el.insertBefore(hero, preservedModeCard);
    el.insertBefore(exitIpCard, preservedModeCard);
    el.insertBefore(trafficCard, preservedModeCard);
    preservedModeCard.querySelectorAll('[data-run-mode]').forEach(button => {
      button.disabled = !running;
      button.style.opacity = running ? '' : '.45';
    });
    paintDashboardProxyModeSelection();
  } else {
    if (preservedModeCard) preservedModeCard.remove();
    requestAnimationFrame(() => requestAnimationFrame(syncSegs));
    el.append(hero, exitIpCard, trafficCard, modeCard);
  }
  // First mount/re-entry of the WebUI should populate the card automatically. All
  // later route/service refreshes still go through this same button click path.
  if (!egressInitialRefreshTriggered) {
    egressInitialRefreshTriggered = true;
    setTimeout(clickDashboardEgressRefreshButton, 0);
  } else if (egressRefreshQueued) setTimeout(clickDashboardEgressRefreshButton, 0);
  // The egress controls are created while detached; synchronize only after insertion.
  syncEgressHideButton();
  // 前面建卡时 DOM 尚未挂载，paintTrafficCard 会因 isConnected 守卫跳过；挂载后再刷一次，
  // 这样首次采样被页面切换/滚动让路时不会露出初始化的 0.00 假数据。
  paintTrafficCard(trafficRefs);
  void connectionModeTracker.refresh();

  // ------- 快捷操作 -------
  const act = card();
  // 四键等分（.qa）：图标 + 两字短标签。比原来的两列大按钮省一半高度，
  // 也把「这一页最常用的四个动作」压在一眼里（示范站的排法）。
  // 文案保持两字是有意的：四列在 360px 窄屏上每格只有 ~76px，三字会被压断行。
  const qaBtn = (label, iconSvg, fn, opts = {}) => h('button', {
    type: 'button', class: opts.cls || '', title: opts.title || label,
    'aria-label': opts.title || label,
    disabled: !!opts.disabled, 'aria-busy': opts.busy ? 'true' : null,
    dataset: opts.dataset || {},
    onclick: fn,
  }, h('span', { html: iconSvg, 'aria-hidden': 'true' }), h('span', { class: 'lbl', text: label }));
  const icon = {
    restart: '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>',
    update: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>',
    panel: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  };
  act.append(h('div', { class: 'qa' },
    qaBtn(serviceRestartBusy ? '重启中' : '重启', icon.restart, restartDashboardService, {
      disabled: loading || serviceRestartBusy, busy: serviceRestartBusy,
      title: serviceRestartBusy ? '重启中…' : '重启模块服务', dataset: { serviceRestart: '1' },
    }),
    qaBtn(configTestBusy ? '校验中' : '校验', icon.check, checkDashboardConfig, {
      disabled: loading || configTestBusy, busy: configTestBusy,
      title: configTestBusy ? '校验中…' : '校验配置', dataset: { configTest: '1' },
    }),
    qaBtn('订阅', icon.update, async () => {
      if (!running) { uiToast('内核未运行'); return; }
      showUpdateAllProviders();
    }, { title: '更新所有订阅', disabled: loading }),
    // 内嵌打开：WebUI 不导航，返回时主页原地还在（不再整页重载）。
    // 内核运行时外部面板会自动下载（metacubexd），层内另有「新窗口」可开真标签页。
    qaBtn('面板', icon.panel, () => openExternalPanel(st), { title: '打开外部面板', disabled: loading }),
  ));
  el.append(act);

  // ------- 日志 -------
  const logCard = card();
  const logBox = h('pre', { class: 'logbox dashboard-logbox', text: '日志加载中…' });
  let lastLogText = '';       // 上次渲染的文本，用于跳过无变化的重绘
  let logInteracting = false; // 用户是否正在框选/长按（此时暂停刷新，避免选区被销毁）

  const markInteract = () => { logInteracting = true; };
  const endInteract = () => { setTimeout(() => { logInteracting = false; }, 1500); };
  logBox.addEventListener('pointerdown', markInteract);
  logBox.addEventListener('touchstart', markInteract, { passive: true });
  // 这三条挂在 document 上：不加清理，主页每重绘一次就多一套闭包（只增不减）
  if (dashInteractCtl) dashInteractCtl.abort();
  dashInteractCtl = new AbortController();
  document.addEventListener('pointerup', endInteract, { signal: dashInteractCtl.signal });
  document.addEventListener('touchend', endInteract, { passive: true, signal: dashInteractCtl.signal });
  document.addEventListener('touchcancel', endInteract, { passive: true, signal: dashInteractCtl.signal });

  const copyBtn = h('button', { class: 'btn sm', text: '复制', onclick: async () => {
    const txt = lastLogText || logBox.textContent || '';
    if (!txt) { uiToast('日志为空'); return; }
    const ok = await copyText(txt);
    uiToast(ok ? `已复制 ${txt.split('\n').length} 行日志` : '复制失败，请长按手动选择', 2200);
  } });
  const pauseBtn = h('button', { class: 'btn sm', onclick: () => {
    logsPaused = !logsPaused;
    syncPauseBtn();
    uiToast(logsPaused ? '已暂停自动刷新' : '已恢复自动刷新', 1500);
    if (!logsPaused) { dashLogStreak = 0; dashLogSkipUntil = 0; loadLogs(true); }      // 恢复时立刻补一次，省去等待轮询
  } });
  function syncPauseBtn() {
    pauseBtn.textContent = logsPaused ? '继续' : '暂停';
    pauseBtn.className = `btn sm ${logsPaused ? 'pri' : ''}`;
  }
  syncPauseBtn();                          // 暂停状态跨页面保留，重绘时按钮文案要跟着同步
  const segWrap = h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px' },
    h('span', { style: 'font-size:13px;color:var(--text-3);flex:1', text: 'mihomo 输出' }),
    copyBtn, pauseBtn,
    h('button', { class: 'btn sm', text: '清空', onclick: async () => {
      await cmdline('logs-clear');
      lastLogText = '';
      dashLogCache.text = ''; dashLogCache.at = 0;   // 缓存作废：否则切出去再进来会画回旧日志
      logBox.innerHTML = '';
      logBox.scrollTop = 0;
      uiToast('已清空运行日志');
      loadLogs(true);   // 立刻重拉，显示清空后状态（之后新日志照常流入）
    } }));
  logCard.append(segWrap, logBox);
  // 日志环常驻（模块级，幂等启动）；重绘只需换上新闭包并复位退避
  dashLogStreak = 0; dashLogSkipUntil = 0;
  // 日志框是每次重绘都新建的节点，lastLogText/logInteracting 要跟着重置；
  // 重进节流：缓存还新鲜就直接同步画出来（不空窗、不往返）；否则首帧强制拉一次
  const seedable = dashLogCache.at > 0;
  const logsFresh = seedable && Date.now() - dashLogCache.at < 2500;
  const cachedLogText = dashLogCache.text || (running ? '(暂无日志输出)' : '内核未运行');
  lastLogText = seedable ? cachedLogText : '';
  logInteracting = false;
  const logCls = (line) => {
    if (/\bwarning|WARN/i.test(line)) return 'lv-warn';
    if (/\berror|fatal|panic|ERR/i.test(line)) return 'lv-err';
    if (/\bdebug/i.test(line)) return 'lv-debug';
    return 'lv-info';
  };
  async function loadLogs(force = false) {
    if (panelForeground) return false;
    // 用户正在框选 / 长按复制 / 滚动或拖动本页，或手动暂停时，不碰 DOM ——
    // 否则选区被销毁、滚动帧被 120 行的样式重算抢走（日志流入时的「顿一下」）
    if (!force && (logsPaused || logInteracting || hasSelectionIn(logBox) || userScrollingOrEditing())) return false;
    const r = await readDashboardLogs();
    const errText = String(r?.stderr || '').trim();
    const text = !r || Number(r.errno) !== 0
      ? '日志读取失败：' + (errText || '执行桥未返回有效结果')
      : ((r.stdout || '').trim() || (running ? '(暂无日志输出)' : '内核未运行'));
    // readDashboardLogs 已保存结果，切页只影响 DOM 更新。
    if (panelForeground || !logBox.isConnected || (!force && (logsPaused || logInteracting || hasSelectionIn(logBox) || userScrollingOrEditing()))) return false;
    // 内容无变化则完全不动 DOM（连滚动位置都不用碰）
    if (!force && text === lastLogText) return false;
    lastLogText = text;
    paintLogs(text, force);
    return true;
  }
  const paintLogs = (text, follow) => {
    const lines = text.split('\n');
    // 末尾空行（报错文本带的换行）会裂出一张空白日志卡：丢弃
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    // 增量刷新：按行号复用节点，只改写真正变化的行。旧实现每次整盒重建，
    // 而日志几乎每秒都有新行 → 等于每秒一次全量重排，必吃滚动帧
    // 「日志加载中…」占位是纯文本节点，children 看不见它——不清掉会永远卡在首行
    while (logBox.firstChild && logBox.firstChild.nodeType === 3) logBox.removeChild(logBox.firstChild);
    for (let i = 0; i < lines.length; i++) {
      let row = logBox.children[i];
      if (!row) { row = h('div', {}); logBox.append(row); }
      if (row.textContent !== lines[i]) row.textContent = lines[i];
      const cl = logCls(lines[i]);
      if (row.className !== cl) row.className = cl;
    }
    while (logBox.children.length > lines.length) logBox.removeChild(logBox.lastChild);
    // 每次日志内容更新后始终跟随最新一行。
    logBox.scrollTop = logBox.scrollHeight;
  };
  // 先挂载再绘制：脱离 DOM 时 scrollHeight 为 0，无法定位到最新日志。
  el.append(logCard);
  if (seedable) paintLogs(cachedLogText, true);
  dashLogsFn = loadLogs;
  startDashLogLoop();
  if (!logsFresh) loadLogs(true); // 首次读取不能被连续切页饿死；普通日志环仍避让交互。

  // ------- 配置错误提示 -------
  if (state.cfgError) el.append(note('⚠ ' + state.cfgError, 'danger'));

  // ------- 版本自检（装机版本一目了然，防止刷错旧包） -------
  el.append(h('div', { style: 'text-align:center;font-size:11.5px;color:var(--text-3);padding:16px 0 6px;user-select:text',
    text: `Mihomo Box${state.moduleVersion ? ' · 模块 ' + state.moduleVersion : ' · 模块版本读取中…'}` }));
}

// Dashboard status/service updates rebuild the long page in place. Preserve the document
// scroll offset across the transient empty-content layout so lifecycle updates do not throw
// users back to the top while they are reading the log section.
function renderDashboardKeepingScroll(el) {
  return renderKeepScroll(() => renderDashboard(el));
}

// ================= 工具页 =================
// 两张大卡的展开状态：默认收起 —— 锚点面板会按锚点数量摊很长、浏览器访问卡的地址列表 +
// 二维码占地也不小，默认收起工具页才一眼扫得完。存模块级变量而不是 DOM 上：工具页仍有
// 整页重建的路径（内容代数变化），状态挂 DOM 会被重建冲掉，用户展开一次就自己合上了。
let toolsCoreOpen = false, toolsAnchorOpen = false, toolsWebOpen = false, toolsNetMatchOpen = false;
let toolsBackupOpen = false, toolsActionTraceOpen = false, toolsUiLogOpen = false;

// ================= 配置源码页（顶栏「配置源码」按钮） =================
// 源码编辑器从「工具页里的一张折叠卡」提为全局单例：DOM 只建一次，反复开关弹层不丢
// 输入中的内容、光标与滚动位置。锚点面板的「定位 / 引用行」也走同一个实例 —— 定位到
// 没挂进文档的文本域等于什么都没发生，所以定位前会先把弹层打开。
// 现在是与配置页其它子页一样的整页切换（#page-c-source），底部操作条「重新加载 / 保存」在页面里。
// 编辑器高度下限（px）：保证输入法弹出时仍有可读的编辑区。高度上限就是弹层自身的
// CSS max-height —— 编辑器直接占满弹层可用空间。
const SRC_MIN_H = 180;
// 视口变化（输入法弹出/收起、旋转）后重新排一次编辑器高度。用 rAF 合并：安卓输入法动画期间
// 每帧都可能来一条 resize，逐条处理只会抖，合并后跟着弹层一起平滑变化。
let srcFitRaf = 0;
function scheduleSrcFit() {
  if (srcFitRaf || typeof requestAnimationFrame !== 'function') return;
  srcFitRaf = requestAnimationFrame(() => { srcFitRaf = 0; if (srcEditor && srcEditor.fit) srcEditor.fit(); });
}
if (typeof window !== 'undefined') {
  window.addEventListener('resize', scheduleSrcFit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', scheduleSrcFit);
  // 抓条手势期间被跳过的重排，在这里补上（手势内不会改高度，松手那一刻才生效）
  document.addEventListener('pointerup', scheduleSrcFit, true);
  document.addEventListener('touchend', scheduleSrcFit, true);
  // core.js 的键盘兜底改写 --kb-h（浏览器模式输入法弹出/收起）后，编辑器高度跟着重排
  document.addEventListener('kb:h', scheduleSrcFit);
}
let srcEditor = null;

// textarea 按浏览器标准把 CRLF 归一为 LF；仅换行编码不同不算用户编辑。
const sourceAreaValue = () => String(state.raw || '').replace(/\r\n?/g, '\n');
// 编辑器没建过 = 还没打开过源码弹层：此时草稿 state.raw 就是唯一事实，没有「未提交的输入」。
const srcArea = () => (srcEditor ? srcEditor.area : null);
// 把文本域里还没进草稿的末尾输入补进草稿（锚点面板做手术式改写前必须先同步）。
function flushSrcEditor() {
  if (srcEditor && srcEditor.area.value !== sourceAreaValue()) editConfigSource(srcEditor.area.value);
}
// 草稿 → 编辑器（别处改动：锚点面板、恢复备份、放弃更改、保存后清理脏标记…）。
function syncSrcEditor() {
  if (!srcEditor) return;
  const { area, checkValid, syncGutter } = srcEditor;
  if (area.value !== sourceAreaValue()) {
    const top = area.scrollTop, left = area.scrollLeft;
    if (srcEditor.recordUndo) srcEditor.recordUndo(area.value);
    area.value = state.raw;
    if (srcEditor.setUndoCurrent) srcEditor.setUndoCurrent(area.value);
    area.scrollTop = top; area.scrollLeft = left;
  }
  checkValid(); syncGutter(true);
  if (srcEditor.syncUndo) srcEditor.syncUndo();
}

// 配置文件诊断：三方对比「①面板内存 ②桥接实时读取 ③设备端磁盘」，
// 一眼定位「面板显示旧值而文件是新值」卡在哪一层（内存滞后 / 桥接读取 / 看错文件 / 新面板未生效）。
// 只读操作，不改任何文件；结果可一键复制发给开发者。
async function runSrcDiagnostics() {
  if (DEMO) { uiToast('演示模式无设备文件，诊断不可用', 3000); return; }
  if (runSrcDiagnostics.busy) return;
  runSrcDiagnostics.busy = true;
  uiToast('正在诊断…', 1600);
  try {
    const norm = s => String(s == null ? '' : s);
    const byteLen = s => { try { return new TextEncoder().encode(s).length; } catch (e) { return s.length; } };
    const lines = [];

    // —— 面板身份：刷入指纹 + 页面资源 URL（一眼判断新面板是否真的在跑）——
    let stamp = '';
    try { const rr = await fetch('install.stamp', { cache: 'no-store' }); if (rr.ok) stamp = (await rr.text()).trim(); } catch (e) { /* 离线等 */ }
    let asset = '';
    try { const el = document.querySelector('script[type="module"]'); asset = (el && el.src) || ''; } catch (e) { /* 未知 */ }
    lines.push('【面板身份】',
      `刷入指纹: ${stamp || '（读取失败）'}`,
      `页面资源: ${asset || '（未知）'}`,
      `未保存改动: ${state.dirty ? '有' : '无'}`, '');

    // —— ① 内存 ② 桥接 cat ——
    const memLen = byteLen(norm(state.raw));
    let catLen = null, catNote = '';
    try {
      const r = await readText(CONFIG_PATH);
      if (r.stdout.trim() === '__READ_FAIL__') catNote = '文件读取失败(__READ_FAIL__)';
      else catLen = byteLen(norm(r.stdout));
    } catch (e) { catNote = String((e && e.message) || e); }

    // —— ③ 设备端磁盘（shell 直读，绕过面板内容通道）——
    let sh = { stdout: '', stderr: '' };
    try {
      const cmd = 'P=' + shq(CONFIG_PATH) + '; B=' + shq(WORKDIR) + '; M=' + shq(MODDIR)
        + '; echo --ls--; ls -l "$P" 2>&1'
        + '; echo --link--; readlink -f "$P" 2>&1'
        + '; echo --size--; wc -c < "$P" 2>&1'
        + '; echo --hash--; sha256sum "$P" 2>/dev/null; md5sum "$P" 2>/dev/null'
        + '; echo --backups--; ls -lt "$B/backup" 2>/dev/null | head -6';
      sh = await shell(cmd);
    } catch (e) { sh.stderr = String((e && e.message) || e); }
    const diskSize = Number((/--size--\n(\d+)/.exec(sh.stdout) || [])[1]);

    const diskOk = diskSize > 0 && diskSize === catLen;
    const memOk = catLen != null && catLen === memLen;
    const allOk = memOk && diskOk;
    lines.push(`【三方对比】${allOk ? '✅ 正常' : '⚠️ 异常'}（①=②=③ 才正常）`,
      `① 面板内存草稿: ${memLen} 字节`,
      `② 桥接实时读取: ${catLen == null ? '失败（' + catNote + '）' : catLen + ' 字节'}`,
      `③ 磁盘真实大小: ${diskSize > 0 ? diskSize + ' 字节' : '未知'}`, '');
    if (catLen != null) {
      if (memOk) lines.push('① = ②：面板内存与文件内容一致。');
      else lines.push(`① ≠ ②（差 ${memLen - catLen} 字节）：面板内存里的配置不是文件内容 —— 读取/加载层问题。`);
      if (diskSize > 0) {
        if (diskOk) {
          lines.push('② = ③：桥接读取与磁盘完全一致。');
        } else {
          lines.push(`② ≠ ③（差 ${diskSize - catLen} 字节）：桥接读取可能被截断或变形。`);
        }
      }
      if (allOk) lines.push('✅ 结论：三方一致，配置已正确落盘，面板显示即文件内容。');
      lines.push('');
    }

    lines.push('【磁盘详情】', sh.stdout || '(无输出)');
    if (sh.stderr) lines.push('', '【错误输出】', sh.stderr);
    lines.push('', '【怎么读】',
      '· 刷入指纹 ≠ 你刚刷的版本 → 新面板没生效：重启手机后重试；',
      '· ①≠② → 面板拿到的不是文件内容（读取/加载层）；',
      '· ①=②=③ → 正常；',
      '· 三方一致但字段仍显示旧值 → 页面渲染层；',
      '· 文件管理器看到的 md5 与上面不同 → 看的是另一份文件（backup/ 里是每次保存前的自动备份）。');

    const text = lines.join('\n');
    const close = openChildSheet('配置文件诊断',
      note('对比「面板内存 / 桥接读取 / 磁盘」三方，定位参数值不一致发生在哪一层。'),
      h('pre', { class: 'logbox', style: 'max-height:46vh;overflow:auto;white-space:pre', text }),
    );
    setSheetFooter(
      h('button', { class: 'btn', style: 'flex:1', text: '复制结果', onclick: async () => {
        const ok = await copyText(text);
        uiToast(ok ? '已复制' : '复制失败，请长按内容手动复制');
      } }),
      h('button', { class: 'btn pri', style: 'flex:1', text: '关闭', onclick: close }),
    );
  } finally { runSrcDiagnostics.busy = false; }
}

function ensureSrcEditor() {
  if (srcEditor) return srcEditor;
  const gutter = h('div', { class: 'code-gutter', text: '1' });
  const area = h('textarea', { id: 'configSource', rows: 24, class: 'code-area', 'data-no-autogrow': '1', spellcheck: false,
    wrap: 'off', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off',
    style: 'flex:1 1 auto;width:auto;min-width:0;user-select:text' });
  // 行号列 + 文本区组成编辑器整体。尺寸由 fitSrcEditor() 按「可用空间」算成像素值（宽度满宽、
  // 高度占满弹层可用空间）：
  // 之前写成 `aspect-ratio:1/1; max-height:min(56vh,520px)`，一旦输入法弹出把布局视口压矮，
  // 上限（56vh）小于宽度，aspect-ratio 会把**宽度也一起收**（转移尺寸），编辑器变成一个小方块
  // —— 字号没变，肉眼看着就是「内容框被缩放」。所以：宽度永远满宽，高度只向下收缩。
  // 镜像层：查找时叠在文本区下面，画出匹配项的高亮（与文本区同排版、同滚动，文字透明）
  const mirror = h('div', { class: 'code-area src-mirror', 'aria-hidden': 'true' });
  const editorBox = h('div', { class: 'code-wrap src-editor' }, gutter, mirror, area);
  // 自动换行（工具行按钮切换，状态持久化）：开启后文本区与镜像层都按换行排版，行号列改为逐行高度
  let wrapOn = false;
  const validBadge = h('span', { class: 'badge', text: '加载中' });
  const checkValid = () => {
    validBadge.className = state.cfgError ? 'badge r' : 'badge g';
    validBadge.textContent = state.cfgError ? 'YAML 错误' : 'YAML 合规';
    validBadge.title = state.cfgError || '';
  };
  // 行号同步：行数只在内容变化时重算；滚动路径 O(1) 仅跟 scrollTop。
  // 旧实现在每次 scroll 事件里都全量 split('\n')——大文件高频滚动时正是编辑器卡顿的直接原因
  const syncGutter = (force) => {
    if (force) {
      if (wrapOn) scheduleWrapGutter();   // 换行模式：行号按每行实际占用的视觉高度排（见 buildWrapGutter）
      else {
        const n = area.value.split('\n').length;
        if (syncGutter.n !== n) { syncGutter.n = n; gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); }
      }
      syncMirrorPad();   // 镜像层内边距随字号/布局读取（可能在首次显示前读到的是 0）
    }
    gutter.scrollTop = area.scrollTop;
  };
  // ---------- 自动换行：行号与换行后的视觉行对齐 ----------
  // 不换行时一行 = 一个行号，行号列是一整块文本。换行后一个逻辑行可能占好几行视觉行，
  // 行号必须按「每个逻辑行的实际高度」排：用一块与文本区同宽、同字体、同内边距的隐藏测量块，
  // 逐行量出高度（用 getBoundingClientRect 保留小数，避免字号为小数时逐行取整后累积漂移），
  // 再为每个逻辑行生成一格行号，格高 = 该行的视觉高度。只在换行模式下、且内容/宽度/字号变化时重算，
  // 合并到下一帧一次完成，不影响不换行时的路径。
  const wrapMeasure = h('div', { class: 'src-wrap-measure wrap', 'aria-hidden': 'true' });
  editorBox.appendChild(wrapMeasure);
  let wrapRaf = 0;
  const scheduleWrapGutter = () => {
    if (wrapRaf) return;
    wrapRaf = requestAnimationFrame(() => { wrapRaf = 0; buildWrapGutter(); });
  };
  function buildWrapGutter() {
    if (!wrapOn) return;
    const lines = area.value.split('\n');
    const cs = getComputedStyle(area);
    wrapMeasure.style.cssText = [
      'width:' + area.clientWidth + 'px',
      'font-family:' + cs.fontFamily, 'font-size:' + cs.fontSize, 'font-weight:' + cs.fontWeight,
      'line-height:' + cs.lineHeight, 'letter-spacing:' + cs.letterSpacing, 'tab-size:' + cs.tabSize,
      'padding:' + cs.paddingTop + ' ' + cs.paddingRight + ' ' + cs.paddingBottom + ' ' + cs.paddingLeft,
    ].join(';');
    wrapMeasure.replaceChildren(...lines.map(t => h('div', { text: t || ' ' })));   // 空行放一个空格，保证占一行高
    const kids = wrapMeasure.children;
    const heights = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) heights[i] = kids[i].getBoundingClientRect().height;   // 先集中读，再写
    const frag = document.createDocumentFragment();
    for (let i = 0; i < lines.length; i++) {
      const cell = document.createElement('div');
      cell.style.height = heights[i] + 'px';
      cell.textContent = String(i + 1);
      frag.appendChild(cell);
    }
    gutter.replaceChildren(frag);
    wrapMeasure.replaceChildren();
    gutter.scrollTop = area.scrollTop;
  }
  // 宽度变化（旋转、弹层尺寸变化）会改变换行，只在宽度真的变了时重算，高度变化不触发
  let wrapLastW = -1;
  if (window.ResizeObserver) new ResizeObserver(() => {
    if (!wrapOn || area.clientWidth === wrapLastW) return;
    wrapLastW = area.clientWidth; scheduleWrapGutter();
  }).observe(area);
  // 镜像层内边距与文本区一致，查找高亮才能逐字对齐。
  // 内容宽度也必须逐像素一致：文本区有竖滚动条时内容宽度会少一块滚动条宽（其
  // clientWidth 本来就不含滚动条，行号测量块也是按 clientWidth 量的，所以行号是对的），
  // 而镜像层是 overflow:hidden、没有滚动条，默认按整格宽排版、比文本区宽。无换行时
  // 只影响横向滚动范围、看不出来；自动换行时每视觉行多挤进一两个字，漂移沿长行累积，
  // 匹配框就逐行错位（真机截图：框落在同列上方几行、或同行偏左几个字）——按实测差把
  // 镜像层右边距补齐（镜像层可见时用两者 clientWidth 之差；隐藏时量不到镜像层，
  // 退回文本区自身的 offsetWidth-clientWidth，即滚动条+边框宽，本例边框为 0）。
  function syncMirrorPad() {
    const cs = getComputedStyle(area);
    mirror.style.paddingTop = cs.paddingTop; mirror.style.paddingBottom = cs.paddingBottom;
    mirror.style.paddingLeft = cs.paddingLeft;
    let extra = 0;
    if (mirror.clientWidth && area.clientWidth) extra = mirror.clientWidth - area.clientWidth;
    else if (area.offsetWidth) extra = area.offsetWidth - area.clientWidth;
    mirror.style.paddingRight = Math.max(0, (parseFloat(cs.paddingRight) || 0) + extra) + 'px';
  }
  // 可见时的滚动位置：弹层一隐藏，文本域的 scrollTop 会被浏览器钳成 0（display:none 后
  // 既读不回原值，也常在钳位时补发一个 scroll 事件），所以只在「确实还渲染着」的时候记一份，
  // 重挂后放回去 —— 关掉再打开仍停在刚才看的那一行。
  let lastTop = 0;
  // 全局草稿接口保留输入中的文本；160ms 合并校验，点别处/保存时同步完成校验。
  area.addEventListener('input', () => {
    if (!undoGroupTimer) recordUndo(lastUndoValue, lastUndoSelection);
    clearTimeout(undoGroupTimer);
    undoGroupTimer = setTimeout(() => { undoGroupTimer = 0; }, 650);
    lastUndoValue = area.value;
    rememberUndoSelection();
    editConfigSource(area.value); syncGutter(true); if (srcEditor.syncUndo) srcEditor.syncUndo();
  });
  area.addEventListener('change', () => { flushSrcEditor(); flushConfigSource(); });
  area.addEventListener('blur', () => { flushSrcEditor(); flushConfigSource(); });
  area.addEventListener('scroll', () => {
    gutter.scrollTop = area.scrollTop;
    mirror.scrollTop = area.scrollTop; mirror.scrollLeft = area.scrollLeft;   // 查找高亮层跟随
    if (area.scrollTop > 0 && area.getClientRects().length) lastTop = area.scrollTop;
  });
  area.value = state.raw || '';
  const cleanUndoBaseline = state.dirty ? null : area.value;
  const undoHistory = [];
  let lastUndoValue = area.value, undoGroupTimer = 0;
  let lastUndoSelection = { start: area.selectionStart || 0, end: area.selectionEnd || 0, top: area.scrollTop, left: area.scrollLeft };
  const currentUndoSelection = () => ({ start: area.selectionStart || 0, end: area.selectionEnd || 0, top: area.scrollTop, left: area.scrollLeft });
  const rememberUndoSelection = () => { lastUndoSelection = currentUndoSelection(); };
  const recordUndo = (previous, selection = currentUndoSelection()) => {
    if (!undoHistory.length || undoHistory[undoHistory.length - 1].value !== previous)
      undoHistory.push({ value: previous, ...selection });
    if (undoHistory.length > 100) undoHistory.shift();
  };
  ['select', 'keyup', 'click', 'touchend'].forEach(type => area.addEventListener(type, rememberUndoSelection));
  syncGutter(true);

  // ---------- 双指捏合缩放源码字号 ----------
  // 视口 meta 已是 user-scalable=no（整页禁缩放），行号列与文本区的字体度量又必须逐行对齐，
  // 所以在编辑器容器上自己实现捏合手势：两指间距映射为字号，同步应用到文本区 + 行号列
  // （两者同字号 + 同单位行高，逐行对齐不破）；缩放期间按两指中点锚定内容坐标，
  // 捏着哪行、那行就留在指下，不会像整页 zoom 那样整块跳走。
  // 范围钳在 10–30px（基准 12.5px = 80%–240%），松手写入 localStorage，下次打开仍保持。
  const SRC_FONT_BASE = 12.5, SRC_FONT_MIN = 10, SRC_FONT_MAX = 30;
  const clampSrcFont = px => Math.min(SRC_FONT_MAX, Math.max(SRC_FONT_MIN, px));
  const applySrcFont = () => {
    const px = srcFontPx + 'px';
    area.style.fontSize = px;
    gutter.style.fontSize = px;   // 行号列必须与文本区同字号，逐行对齐才不会错位
    mirror.style.fontSize = px;   // 查找高亮层同字号
    syncMirrorPad();
    if (wrapOn) scheduleWrapGutter();   // 字号变了，换行位置随之变化
  };
  let srcFontPx = SRC_FONT_BASE, srcFontStored = SRC_FONT_BASE;
  try {
    const savedFont = parseFloat(localStorage.getItem('mihomo-src-font-px'));
    if (savedFont >= SRC_FONT_MIN && savedFont <= SRC_FONT_MAX) {
      srcFontPx = srcFontStored = savedFont;
      applySrcFont();   // 只在确实捏过（有记忆值）时才落内联字号：没捏过的用户跟随 CSS 基准
    }
  } catch (_) { /* localStorage 不可用：缩放只在本次会话内生效 */ }
  // 捏合过程中的字号指示徽标：悬在编辑器右上角（pointer-events:none 不挡点按/选区），
  // 松手再淡出——长程编辑里用户需要即时知道当前是百分之多少。
  const zoomBadge = h('div', { class: 'src-zoom-badge', 'aria-hidden': 'true', text: '100%' });
  editorBox.appendChild(zoomBadge);
  let zoomHideT = 0;
  const holdZoomBadge = () => { clearTimeout(zoomHideT); zoomBadge.classList.add('on'); };
  const fadeZoomBadge = () => {
    clearTimeout(zoomHideT);
    zoomHideT = setTimeout(() => zoomBadge.classList.remove('on'), 800);
  };
  let pinch = null;   // { d0, px0, mx, my, offX, offY, cx, cy }
  editorBox.addEventListener('touchstart', (e) => {
    clearTimeout(zoomHideT);   // 连续捏合：上一段的淡出计时别把本次徽标收掉
    if (e.touches.length !== 2) { pinch = null; return; }
    const [a, b] = e.touches;
    const d0 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (d0 < 10) { pinch = null; return; }   // 两指几乎叠合：间距噪声大，放弃本次捏合
    const rect = area.getBoundingClientRect();
    const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2;
    // 锚点取两指中点：单指锚点在捏合中旋转/平移时会来回甩，中点最稳。
    // cx/cy = 中点下的内容坐标（含滚动偏移）；每帧按字号比例摆回同一屏幕位置。
    pinch = { d0, px0: srcFontPx, mx, my,
      offX: mx - rect.left, offY: my - rect.top,
      cx: area.scrollLeft + mx - rect.left, cy: area.scrollTop + my - rect.top };
    zoomBadge.textContent = Math.round(srcFontPx / SRC_FONT_BASE * 100) + '%';
    holdZoomBadge();
  }, { passive: false });
  editorBox.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length < 2) return;
    const [a, b] = e.touches;
    const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (!d) return;
    e.preventDefault();   // 捏合期间收回原生平移/长按选区/页面手势，这段手势独占给字号缩放
    const px = clampSrcFont(pinch.px0 * d / pinch.d0);
    if (px === srcFontPx) return;
    srcFontPx = px;
    applySrcFont();
    // 锚点补偿：内容坐标随字号等比放大，把捏合中点下的那一点按比例摆回原屏幕位置。
    // 用「当前字号/起始字号」的绝对映射（不是逐帧增量）：钳到上下限后锚点依旧稳定不漂。
    area.scrollLeft = Math.max(0, pinch.cx * (px / pinch.px0) - pinch.offX);
    area.scrollTop = Math.max(0, pinch.cy * (px / pinch.px0) - pinch.offY);
    gutter.scrollTop = area.scrollTop;
    zoomBadge.textContent = Math.round(px / SRC_FONT_BASE * 100) + '%';
    holdZoomBadge();
  }, { passive: false });
  const endPinch = () => {
    if (!pinch) return;
    pinch = null;
    fadeZoomBadge();
    if (srcFontPx !== srcFontStored) {
      srcFontStored = srcFontPx;
      try { localStorage.setItem('mihomo-src-font-px', String(srcFontPx)); } catch (_) {}
    }
  };
  editorBox.addEventListener('touchend', endPinch, { passive: true });
  editorBox.addEventListener('touchcancel', endPinch, { passive: true });
  // iOS Safari 旧版对 touch-action 支持不全，再用 gesture 事件兜一道：编辑器里的捏合
  // 一律 preventDefault，页面级 pinch-zoom 不许从这里启动（新版由上面的 touch-action 收住）。
  editorBox.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });

  // 整理字段顺序 / 上传配置文件
  // Android 的 .yaml MIME 不统一，不给文件选择器加 accept 限制。
  const fileIn = h('input', { type: 'file', style: 'display:none' });

  // 整理字段顺序按钮：将所有配置字段顺序还原为 mihomo 官方配置顺序，格式保持原样（多行块式 / 单行流式）
  const tidyBtn = h('button', {
    class: 'btn sm circle', title: '整理配置字段顺序', 'aria-label': '整理配置字段顺序',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h10M4 18h6"/></svg>',
    onclick: () => {
      flushSrcEditor();
      const curText = area.value || state.raw || '';
      const { err: parseErr } = parseConfigText(curText);
      if (parseErr) {
        uiToast('源码存在 YAML 语法错误，请先修正后再整理', 3800);
        return;
      }
      try {
        const tidied = tidyMihomoConfig(curText);
        if (tidied === curText) {
          uiToast('配置字段顺序已符合官方规范', 2200);
          return;
        }
        const { err: verifyErr } = parseConfigText(tidied);
        if (verifyErr) {
          uiToast('整理后验证失败：' + verifyErr, 4000);
          return;
        }
        recordUndo(area.value); clearTimeout(undoGroupTimer); undoGroupTimer = 0;
        area.value = tidied; lastUndoValue = tidied;
        editConfigSource(tidied);
        syncGutter(true);
        uiToast('✅ 已按官方规范整理配置字段顺序', 2600);
      } catch (e) {
        uiToast('整理配置字段失败：' + (e && e.message ? e.message : e), 4000);
      }
    }
  });

  const undoBtn = h('button', {
    class: 'btn sm circle', title: '回退上一步修改', 'aria-label': '回退上一步修改', hidden: true,
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6"/><path d="M5.6 13a8 8 0 1 0 2.1-6L3 12"/></svg>',
    onclick: () => {
      clearTimeout(undoGroupTimer); undoGroupTimer = 0;
      const previous = undoHistory.pop();
      if (!previous) return;
      area.value = previous.value; lastUndoValue = previous.value;
      if (cleanUndoBaseline != null && previous.value === cleanUndoBaseline) {
        applyConfigText(previous.value);
        undoHistory.length = 0;
      } else {
        editConfigSource(previous.value); flushConfigSource();
      }
      try { area.focus({ preventScroll: true }); } catch (_) { area.focus(); }
      const start = Math.max(0, Math.min(previous.start, area.value.length));
      const end = Math.max(start, Math.min(previous.end, area.value.length));
      area.setSelectionRange(start, end);
      area.scrollTop = previous.top; area.scrollLeft = previous.left;
      rememberUndoSelection();
      syncGutter(true); syncUndo();
      uiToast('已回退上一步修改');
    }
  });
  const syncUndo = () => { undoBtn.hidden = undoHistory.length === 0; };

  const upBtn = h('button', {
    class: 'btn sm circle', title: '上传配置文件', 'aria-label': '上传配置文件',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4"/><path d="M7 8l5-5 5 5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    onclick: () => pickFileWithFeedback(fileIn, upBtn),
  });
  fileIn.addEventListener('change', () => {
    const f = fileIn.files && fileIn.files[0];
    if (!f) return;
    fileIn.value = '';                 // 允许再次选择同一文件
    const rd = new FileReader();
    rd.onload = async () => {
      const txt = String(rd.result || '');
      const { obj, err } = parseConfigText(txt);
      if (err) { uiToast('上传未生效（' + f.name + '）：' + err, 4200); return; }   // 无效文件：保持现有配置不动
      if (!applyConfigDraft(txt, { resetTransparentMode: true })) return;
      uiToast(`✅ ${f.name} 已加入草稿，点「保存配置」写入文件`, 3400);
    };
    rd.onerror = () => uiToast('读取文件失败', 3000);
    rd.readAsText(f);
  });

  // 远程下载配置：按钮摆在「上传配置文件」左旁。弹层里粘贴地址，由设备侧
  // mihomo.sh fetch-url 抓取（curl/wget 回退链，GitHub 地址自动试镜像候选），
  // 与上传同口径：校验通过只进草稿，点「保存配置」才写文件，不直接动配置文件。
  const openRemoteCfgSheet = () => {
    // 与内核页「自定义链接下载」弹窗同款样式：整宽输入框 + 横排「取消 | 下载」，
    // 不带说明文字（语义由成功/失败 toast 承担）。
    const input = h('input', { type: 'text', placeholder: 'https://example.com/config.yaml', style: 'width:100%' });
    try { input.value = localStorage.getItem('mihomo-remote-cfg-url') || ''; } catch (_) {}
    const cancelBtn = h('button', { class: 'btn block', text: '取消' });
    const goBtn = h('button', { class: 'btn block pri', text: '下载' });
    // 叠在源码弹层之上必须用 openChildSheet：openSheet 会清掉父层内容、
    // 关闭时连源码编辑器一起收掉（confirmOnTop 同款结论）。
    const close = openChildSheet('远程下载配置', input,
      h('div', { style: 'display:flex;gap:10px;margin-top:12px' }, cancelBtn, goBtn));
    cancelBtn.onclick = () => close();
    const run = async () => {
      const url = String(input.value || '').trim();
      if (!/^https?:\/\/\S+$/i.test(url)) { uiToast('请输入以 http(s):// 开头的配置地址', 3200); return; }
      if (DEMO) { uiToast('演示模式无设备侧下载通道', 3000); return; }
      goBtn.disabled = true; cancelBtn.disabled = true; goBtn.textContent = '下载中…';
      const r = await cmdline('fetch-url ' + shq(url));
      goBtn.disabled = false; cancelBtn.disabled = false; goBtn.textContent = '下载';
      const body = String((r && r.stdout) || '');
      if (!r || r.errno !== 0 || !body.trim()) {
        uiToast('下载失败：' + (String((r && r.stderr) || '').trim() || '空响应'), 4200);
        return;
      }
      const { err } = parseConfigText(body);
      if (err) { uiToast('下载内容不是有效配置：' + err, 4600); return; }
      if (!applyConfigDraft(body, { resetTransparentMode: true })) return;
      try { localStorage.setItem('mihomo-remote-cfg-url', url); } catch (_) {}
      close();
      uiToast('✅ 远程配置已加入草稿，点「保存配置」写入文件', 3400);
    };
    goBtn.onclick = run;
    // 回车即下载：粘完地址不用再去点按钮（输入框内 Esc 仍走全局的关弹层）
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.defaultPrevented) { e.preventDefault(); run(); } });
    focusTextInput(input);
  };
  const dlBtn = h('button', {
    class: 'btn sm circle', title: '远程下载配置', 'aria-label': '远程下载配置',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v10"/><path d="M7 9l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    onclick: () => openRemoteCfgSheet(),
  });

  // 配置文件诊断按钮：见 runSrcDiagnostics。
  const diagBtn = h('button', {
    class: 'btn sm circle', title: '配置文件诊断', 'aria-label': '配置文件诊断',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l2 7 4-14 2 7h6"/></svg>',
    onclick: () => runSrcDiagnostics(),
  });

  // 弹层底部固定操作条：长源码滚动时「重新加载 / 保存配置」始终可见（保存条 z-index 低于
  // 弹层，弹层开着时够不到它，这两个按钮就是这一刻的保存入口）。
  const reloadBtn = h('button', { class: 'btn', text: '📥 重新加载', onclick: () => {
    const reload = async () => {
      await loadConfig();
      syncSrcEditor();
      undoHistory.length = 0; lastUndoValue = area.value;
      syncUndo();
      // loadConfig 只更新配置模型；当前配置页的 DOM 需要就地重绘，否则仍显示旧值，
      // 直到用户切换页面触发重新渲染才会同步。
      rerenderCurrent();
      uiToast('已重新加载');
    };
    // 用「叠在源码弹层上的确认框」（openChildSheet）：无论确认还是取消，关闭后编辑器
    // 都在原位，不会因为一次确认把刚改的源码关掉。
    if (state.dirty) confirmOnTop('重新加载配置', '将放弃当前未保存的更改，并读取文件中的配置。', '重新加载', reload);
    else reload();
  } });
  const saveBtn = h('button', { class: 'btn pri', text: '💾 保存配置', onclick: async () => {
    flushSrcEditor(); flushConfigSource();
    await saveConfig();      // 与顶部保存共用：备份、写入失败保留草稿、热重载询问
    if (!state.dirty) { undoHistory.length = 0; lastUndoValue = area.value; syncUndo(); }
  } });

  // 搜索字段：放在「整理配置字段顺序」左侧；在源码里逐行查找，点一条跳到该行
  const searchBtn = h('button', {
    class: 'btn sm circle', title: '搜索字段', 'aria-label': '搜索字段',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    onclick: () => openFieldSearch(),
  });
  // 自动换行：搜索按钮右侧。图标为「文字折行」（横线 + 折返箭头）；开启时整个圆形按钮变为强调色
  const wrapBtn = h('button', {
    class: 'btn sm circle src-wrap-btn', title: '自动换行', 'aria-label': '自动换行', 'aria-pressed': 'false',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M3 12h13a3 3 0 0 1 0 6h-4"/><path d="M13 15l-2 3 2 3"/><path d="M3 18h6"/></svg>',
    onclick: () => setWrap(!wrapOn),
  });
  function setWrap(on, persist = true) {
    wrapOn = !!on;
    area.classList.toggle('wrap', wrapOn);
    mirror.classList.toggle('wrap', wrapOn);
    area.setAttribute('wrap', wrapOn ? 'soft' : 'off');
    wrapBtn.setAttribute('aria-pressed', String(wrapOn));
    wrapBtn.title = wrapOn ? '关闭自动换行' : '自动换行';
    if (wrapOn) { area.scrollLeft = 0; mirror.scrollLeft = 0; }   // 换行后不再有横向滚动
    syncGutter.n = -1;   // 行号列从另一种模式重新生成
    syncGutter(true);
    if (persist) { try { localStorage.setItem('mihomo-src-wrap', wrapOn ? '1' : '0'); } catch (_) {} }
  }
  const tools = h('div', { class: 'src-tools' },
    validBadge, undoBtn, searchBtn, wrapBtn, tidyBtn, dlBtn, upBtn, diagBtn, fileIn);
  // 启动时恢复上次的换行状态（只读记忆，不再写回）
  try { if (localStorage.getItem('mihomo-src-wrap') === '1') setWrap(true, false); } catch (_) {}

  // 定位到行：给锚点面板的「定位 / 引用行」用（打开弹层 → 选中该行 → 滚到视口内）。
  const jumpToLine = (ln) => {
    const val = area.value;
    let pos = 0;
    for (let k = 1; k < ln && pos > -1; k++) pos = val.indexOf('\n', pos) + 1;
    if (pos < 0) pos = 0;
    const eol = val.indexOf('\n', pos);
    const end = eol < 0 ? val.length : eol;
    // 浏览器会把 textarea 的「活动选区端」滚进视口。默认正向选择时活动端在行尾，
    // 一条很长的流式锚点就会横向跳到最右边；反向选择把活动端留在行首。
    try { area.focus({ preventScroll: true }); } catch (_) { area.focus(); }
    area.setSelectionRange(pos, end, 'backward');
    const total = val.split('\n').length || 1;
    const placeAtStart = () => {
      area.scrollTop = Math.max(0, (ln - 4) * (area.scrollHeight / total));
      area.scrollLeft = 0;
      gutter.scrollTop = area.scrollTop;
    };
    placeAtStart();
    // Chromium 浏览器模式可能在 focus/选区原生菜单落位后再补一次滚动；连续两帧校正，
    // 管理器 WebView 也走同一路径，定位结果保持一致。
    requestAnimationFrame(() => requestAnimationFrame(placeAtStart));
  };

  // 操作条：重新加载 / 保存（整页子页里贴在编辑器下方）
  const footRow = h('div', { class: 'src-foot' }, reloadBtn, saveBtn);
  // 编辑器高度：宽度始终满宽，高度占满页面剩余空间（底栏让位、操作条与输入法都计入）。
  // 可用高度必须按「弹层能长到多高」算，不能量当前内容区高度 —— 弹层是内容撑开的，
  // 编辑器一矮，弹层跟着矮、内容区也跟着矮，下一帧量出来还是矮的，编辑器就再也长不回去
  // （输入法收起后卡在小尺寸）。弹层上限优先读 .sheet 的 computed max-height：
  // Chromium 系（管理器 WebView / Chrome）会把 min(96dvh, calc(100dvh - kb - top - safe - 8px))
  // 解析成 px，键盘兜底与安全区全部已计入；桌面端居中对话框的 min(86dvh, 920px) 同样适用。
  // 老内核解析不出数字时回退同一公式换算：管理器模式布局视口本身被键盘压矮、--kb-h 恒 0；
  // 浏览器模式（resizes-visual 兜底）布局视口不变，键盘高度由 core.js 写进 --kb-h。
  const fit = () => {
    const page = document.getElementById('page-c-source');
    if (!page || page.hidden || !page.contains(editorBox)) return;
    const vh = document.documentElement.clientHeight || window.innerHeight || 0;
    // 输入法弹出：浏览器模式由 core.js 把键盘高度写进 --kb-h（布局视口不变）；管理器模式布局视口本身已被压矮，--kb-h 为 0
    const kb = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--kb-h')) || 0;
    const top = editorBox.getBoundingClientRect().top;
    // 最下面的操作条要贴着底栏（上方留 12px），不再按页面底部 padding 整块让位
    let bottomLimit = vh - kb - 12;
    const tb = document.querySelector('.tabbar');
    if (tb && tb.getBoundingClientRect().height > 0) bottomLimit = Math.min(bottomLimit, tb.getBoundingClientRect().top - 12);
    // 全局「未保存更改」保存条（fixed，悬在底栏上方）显示时，操作条必须落在它上面，不能被盖住
    const sb = document.getElementById('saveBar');
    if (sb && !sb.hidden) bottomLimit = Math.min(bottomLimit, sb.getBoundingClientRect().top - 8);
    // 编辑框下方的工具行与操作条（含各自的上外边距）占用的高度
    const below = tools.offsetHeight + footRow.offsetHeight
      + (parseFloat(getComputedStyle(tools).marginTop) || 0) + (parseFloat(getComputedStyle(footRow).marginTop) || 0);
    const px = Math.round(Math.max(SRC_MIN_H, bottomLimit - top - below)) + 'px';
    if (editorBox.style.height !== px) { editorBox.style.height = px; syncGutter(false); }
  };

  const saveBarEl = document.getElementById('saveBar');
  if (saveBarEl && typeof MutationObserver === 'function') new MutationObserver(scheduleSrcFit).observe(saveBarEl, { attributes: true, attributeFilter: ['hidden'] });
  srcEditor = { area, gutter, mirror, editorBox, tools, validBadge, undoBtn, tidyBtn, upBtn, fileIn, reloadBtn, saveBtn, footRow, checkValid, syncGutter, syncMirrorPad, syncUndo, recordUndo, setUndoCurrent: value => { lastUndoValue = value; }, jumpToLine, fit, savedTop: () => lastTop };
  srcEditor.find = createSrcFind(srcEditor);
  // 草稿被别处改写时同步编辑器；只在建实例时订阅一次（单例常驻，不必反复挂）。
  onConfigDraftChange(syncSrcEditor);
  return srcEditor;
}

// 弹层内的确认框：与 confirmSheet 同款外观，但走 openChildSheet —— 关闭后原样恢复父层。
function confirmOnTop(title, msg, okText, onOk, cancelText = '取消', danger = false) {
  const close = openChildSheet('',
    h('div', { style: 'text-align:center;padding:8px 0 4px;font-size:17px;font-weight:750', text: title }),
    h('div', { class: 'note', style: 'text-align:center;margin-top:8px', text: msg }),
  );
  setSheetFooter(
    h('button', { class: 'btn block', text: cancelText, onclick: () => close() }),
    h('button', { class: `btn block ${danger ? 'danger' : 'pri'}`, text: okText, onclick: () => { close(); onOk && onOk(); } }),
  );
  return close;
}

// 搜索字段：点工具行的放大镜，打开底部「查找 / 替换」面板（与截图一致）。
function openFieldSearch() {
  ensureSrcEditor().find.open('find');
}

// 查找 / 替换面板的全部状态与界面。匹配项高亮靠镜像层（ed.mirror）：与文本区同排版、同滚动，
// 文字透明，只把匹配处的底色与轮廓画出来；文本区本身照常输入、选中、滚动。
function createSrcFind(ed) {
  const { area, mirror, editorBox, syncMirrorPad } = ed;
  const S = { open: false, mode: 'find', q: '', hits: [], cur: -1, err: '' };
  // 查找选项（区分大小写 / 全词匹配 / 正则）：持久化到 localStorage，下次进入面板沿用
  const OPT_KEY = 'mihomo-src-find-opts';
  const opts = (() => {
    try { const o = JSON.parse(localStorage.getItem(OPT_KEY) || '{}'); return { cs: !!o.cs, ww: !!o.ww, re: !!o.re }; }
    catch (_) { return { cs: false, ww: false, re: false }; }
  })();
  const saveOpts = () => { try { localStorage.setItem(OPT_KEY, JSON.stringify(opts)); } catch (_) {} };
  const svg = d => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

  const count = h('span', { class: 'src-find-count', text: '0/0' });
  const findInput = h('input', { type: 'text', class: 'src-find-input', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: false, 'aria-label': '查找内容' });
  const fieldFind = h('label', { class: 'src-find-field' }, h('span', { class: 'src-find-lbl', text: '查找内容' }), findInput, count);
  const btnUp = h('button', { type: 'button', class: 'src-find-ico', title: '上一个', 'aria-label': '上一个', html: svg('<path d="M6 15l6-6 6 6"/>'), onclick: () => step(-1) });
  const btnDown = h('button', { type: 'button', class: 'src-find-ico', title: '下一个', 'aria-label': '下一个', html: svg('<path d="M6 9l6 6 6-6"/>'), onclick: () => step(1) });
  const rowFind = h('div', { class: 'src-find-row' }, fieldFind, btnUp, btnDown);

  const repInput = h('input', { type: 'text', class: 'src-find-input', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: false, 'aria-label': '替换为' });
  const fieldRep = h('label', { class: 'src-find-field' }, h('span', { class: 'src-find-lbl', text: '替换为' }), repInput);
  const btnRepOne = h('button', { type: 'button', class: 'src-find-ico', title: '替换', 'aria-label': '替换', html: svg('<path d=\"M6.2 2.8L4 5.7l2.2 2.9\"/><path d=\"M4 5.7h11a4.6 4.6 0 0 1 4.6 4.6\"/><path d=\"M17.8 15.4L20 18.3l-2.2 2.9\"/><path d=\"M20 18.3H9a4.6 4.6 0 0 1-4.6-4.6\"/>'), onclick: () => replaceOne() });
  const btnRepAll = h('button', { type: 'button', class: 'src-find-ico', title: '全部替换', 'aria-label': '全部替换', html: svg('<path d=\"M6.2 2.8L4 5.7l2.2 2.9\"/><path d=\"M4 5.7h11a4.6 4.6 0 0 1 4.6 4.6\"/><path d=\"M17.8 15.4L20 18.3l-2.2 2.9\"/><path d=\"M20 18.3H9a4.6 4.6 0 0 1-4.6-4.6\"/><path d=\"M9.4 10.4h6.2\"/><path d=\"M9.4 13.6h6.2\"/>'), onclick: () => replaceAll() });
  const rowRep = h('div', { class: 'src-find-row' }, fieldRep, btnRepOne, btnRepAll);

  const segFind = h('button', { type: 'button', class: 'src-find-seg', text: '查找', onclick: () => setMode('find') });
  const segRep = h('button', { type: 'button', class: 'src-find-seg', text: '替换', onclick: () => setMode('replace') });
  const doneBtn = h('button', { type: 'button', class: 'src-find-done', text: '完成', onclick: () => close() });
  const mkOpt = (key, label, title) => h('button', { type: 'button', class: 'src-find-opt', text: label, title, 'aria-label': title, 'aria-pressed': opts[key] ? 'true' : 'false',
    onclick: (ev) => {
      opts[key] = !opts[key];
      ev.currentTarget.setAttribute('aria-pressed', opts[key] ? 'true' : 'false');
      saveOpts();
      onOptsChanged();
    } });
  const optsWrap = h('div', { class: 'src-find-opts' }, mkOpt('cs', 'Aa', '区分大小写'), mkOpt('ww', 'ab', '全词匹配'), mkOpt('re', '.*', '正则表达式'));
  const foot = h('div', { class: 'src-find-foot' }, h('div', { class: 'src-find-seg-wrap' }, segFind, segRep), optsWrap, doneBtn);
  const bar = h('div', { class: 'src-find', role: 'dialog', 'aria-label': '查找与替换' }, rowFind, rowRep, foot);
  bar.hidden = true;
  document.body.append(bar);

  // 字符宽度（等宽字体）：用于把匹配列滚到视口内
  const charWidth = cs => {
    const p = document.createElement('span');
    p.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-family:${cs.fontFamily};font-size:${cs.fontSize}`;
    p.textContent = 'M'.repeat(50);
    document.body.append(p);
    const w = p.getBoundingClientRect().width / 50;
    p.remove();
    return w || 7;
  };

  // 词边界：字母、数字、下划线与 CJK 等非 ASCII 字符都算「词」
  const WORD = 'A-Za-z0-9_\\u00C0-\\uFFFF';
  const buildRe = () => {
    const q = S.q;
    if (!q) return null;
    let src = opts.re ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (opts.ww) src = `(?<![${WORD}])(?:${src})(?![${WORD}])`;
    return new RegExp(src, 'gm' + (opts.cs ? '' : 'i'));
  };
  const computeHits = () => {
    S.hits = []; S.err = '';
    let re;
    try { re = buildRe(); } catch (e) { S.err = String(e && e.message || e); return; }
    if (!re) return;
    const text = String(area.value || '');
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }   // 零宽匹配不算一处，避免死循环
      S.hits.push({ s: m.index, e: m.index + m[0].length, m });
    }
  };
  // 替换文本：正则模式下展开 $& 与 $1…$99；普通模式原样替换
  const expandRep = (rep, m) => {
    if (!opts.re) return rep;
    return rep.replace(/\$(\$|&|\d{1,2})/g, (x, t) => t === '$' ? '$' : t === '&' ? m[0] : (m[Number(t)] ?? ''));
  };
  const setCount = () => {
    count.classList.toggle('bad', !!S.err);
    count.textContent = S.err ? '正则错误' : `${S.hits.length && S.cur >= 0 ? S.cur + 1 : 0}/${S.hits.length}`;
    count.title = S.err || '';
  };
  const onOptsChanged = () => {
    if (!S.open) return;
    computeHits();
    S.cur = -1;
    if (S.hits.length) reveal(firstHitFrom(area.selectionEnd || 0));
    else { paint(); setCount(); }
  };
  // 镜像层：整段文本（保证滚动范围与文本区一致）+ 匹配处包成 <mark>
  const paint = () => {
    if (!S.open) return;
    const text = String(area.value || '');
    const frag = document.createDocumentFragment();
    let pos = 0;
    S.hits.forEach((ht, k) => {
      if (ht.s > pos) frag.append(text.slice(pos, ht.s));
      const m = document.createElement('mark');
      m.className = 'src-hit' + (k === S.cur ? ' cur' : '');
      m.textContent = text.slice(ht.s, ht.e);
      frag.append(m);
      pos = ht.e;
    });
    if (pos < text.length) frag.append(text.slice(pos));
    if (!text || text.endsWith('\n')) frag.append(' ');   // 末尾换行在 pre 里不占行，补一格与文本区的末行对齐
    mirror.replaceChildren(frag);
    if (syncMirrorPad) syncMirrorPad();   // 内容已填好、镜像层可见时按实测宽度差补右边距（换行模式下决定每行折在哪）
    mirror.scrollTop = area.scrollTop; mirror.scrollLeft = area.scrollLeft;
  };
  // 选中第 i 处（不抢焦点：搜索框保持输入），并把它滚到视口内
  const reveal = (i) => {
    S.cur = i;
    const st = S.hits[i].s;
    area.setSelectionRange(st, S.hits[i].e);
    paint(); setCount();   // 先画好高亮（含当前处）：换行模式下镜像层与文本区同排版，才能量出匹配的真实位置
    const cs = getComputedStyle(area);
    const lh = parseFloat(cs.lineHeight) || 20;
    if (area.classList.contains('wrap')) {
      // 自动换行：一条逻辑行折成多个视觉行，「逻辑行号×行高」不再对应滚动位置——长行内
      // 逐处跳转时视图会一直钉在行首（真机：选到第 12 处仍停在原位，当前框留在视口外）。
      // 改用镜像层里当前 mark 的实测位置做「滚进视口」：上下各留 4 行余量，已在视口内则不动。
      const el = mirror.querySelectorAll('mark.src-hit')[i];
      if (el) {
        const r = el.getBoundingClientRect();
        const y = r.top - mirror.getBoundingClientRect().top + mirror.scrollTop;
        const y2 = y + r.height;
        const topMin = area.scrollTop + 4 * lh, botMax = area.scrollTop + area.clientHeight - 4 * lh;
        if (y < topMin || y2 > botMax) {
          // 在视口上方滚到顶部第 5 行；在下方且整段装得下就贴底边留 4 行，装不下（匹配本身
          // 折的行数比视口还多）也对齐顶部
          const target = y < topMin || y2 - y > area.clientHeight - 8 * lh ? y - 4 * lh : y2 - area.clientHeight + 4 * lh;
          area.scrollTop = Math.min(Math.max(0, target), Math.max(0, area.scrollHeight - area.clientHeight));
        }
      }
      area.scrollLeft = 0;   // 换行后没有横向滚动
    } else {
      const text = String(area.value || '');
      const before = text.slice(0, st);
      const ln = before.split('\n').length;
      const col = st - (before.lastIndexOf('\n') + 1);
      area.scrollTop = Math.max(0, (ln - 4) * lh);
      area.scrollLeft = Math.max(0, col * charWidth(cs) - 80);
    }
    mirror.scrollTop = area.scrollTop; mirror.scrollLeft = area.scrollLeft;
  };
  const firstHitFrom = (pos) => { const k = S.hits.findIndex(x => x.s >= pos); return k < 0 ? 0 : k; };
  const step = (d) => {
    const n = S.hits.length;
    if (!n) return;
    const next = S.cur < 0 ? (d > 0 ? 0 : n - 1) : (S.cur + d + n) % n;
    reveal(next);
  };
  const replaceOne = () => {
    if (!S.hits.length) return;
    const k = S.cur < 0 ? 0 : S.cur;
    const hit = S.hits[k], st = hit.s, en = hit.e;
    const rep = expandRep(repInput.value, hit.m);
    const v = String(area.value || '');
    area.value = v.slice(0, st) + rep + v.slice(en);
    area.dispatchEvent(new Event('input', { bubbles: true }));   // 与手工输入同一条路径：撤销、草稿、校验
    computeHits();
    if (!S.hits.length) { S.cur = -1; paint(); setCount(); return; }
    reveal(firstHitFrom(st + rep.length));
  };
  const replaceAll = () => {
    if (!S.hits.length) return;
    const rawRep = repInput.value;
    const v = String(area.value || '');
    let out = '', pos = 0;
    S.hits.forEach(ht => { out += v.slice(pos, ht.s) + expandRep(rawRep, ht.m); pos = ht.e; });
    out += v.slice(pos);
    const n = S.hits.length;
    area.value = out;
    area.dispatchEvent(new Event('input', { bubbles: true }));
    computeHits(); S.cur = -1; paint(); setCount();
    uiToast(`已替换 ${n} 处`, 2000);
  };
  const setMode = (m) => {
    S.mode = m;
    rowRep.hidden = m !== 'replace';
    segFind.classList.toggle('on', m === 'find');
    segRep.classList.toggle('on', m === 'replace');
  };
  // 查找内容变化：算出全部匹配，并定位到光标之后的第一处
  findInput.addEventListener('input', () => {
    S.q = findInput.value;
    computeHits();
    if (S.hits.length) reveal(firstHitFrom(area.selectionEnd || 0));
    else { S.cur = -1; paint(); setCount(); }
  });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') close();
  });
  repInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
    else if (e.key === 'Escape') close();
  });
  // 文本区被改动（输入、替换、撤销）时同步匹配与高亮；不滚动，免得打字时视口乱跳
  area.addEventListener('input', () => {
    if (!S.open) return;
    computeHits();
    if (S.cur >= S.hits.length) S.cur = S.hits.length - 1;
    paint(); setCount();
  });

  function open(mode) {
    if (mode) setMode(mode);
    S.open = true;
    bar.hidden = false;
    editorBox.classList.add('src-finding');
    // 文本区里选中了一小段文字：当作查找内容预填（单行、不太长）
    const sel = String(area.value || '').slice(area.selectionStart, area.selectionEnd);
    if (sel && !sel.includes('\n') && sel.length <= 80) findInput.value = sel;
    S.q = findInput.value;
    computeHits();
    if (S.hits.length) reveal(firstHitFrom(area.selectionEnd || 0));
    else { S.cur = -1; paint(); setCount(); }
    try { findInput.focus({ preventScroll: true }); } catch (_) { findInput.focus(); }
  }
  function close() {
    if (!S.open) return;
    S.open = false;
    bar.hidden = true;
    editorBox.classList.remove('src-finding');
    mirror.replaceChildren();
    S.hits = []; S.cur = -1;
  }
  return { open, close, isOpen: () => S.open };
}

// 把编辑器挂进配置源码页（幂等：已挂着就不动，文本域内容、光标与滚动都保留）。
function mountSrcPage(el) {
  const ed = ensureSrcEditor();
  const page = el || document.getElementById('page-c-source');
  if (!page || ed.editorBox.parentNode === page) return;
  page.replaceChildren(ed.editorBox, ed.tools, ed.footRow);   // 编辑框在上；其下：YAML 合规 + 工具按钮；最下：重新加载 / 保存
}
// 打开配置源码页。opts.line：打开后定位到该行（锚点面板的定位入口）。
// 与配置页其它子页一样整页切换：切走前文本域的滚动位置已记在 savedTop，切回后补回。
function openSourceSheet(opts = {}) {
  const ed = ensureSrcEditor();
  let keepTop = null;
  if (current !== 'page-c-source') {
    keepTop = ed.savedTop() || ed.area.scrollTop || 0;
    navTo('page-c-source');
  }
  mountSrcPage();
  syncSrcEditor();          // 切走期间别处可能改过草稿（恢复备份 / 放弃更改 / 面板改写）
  if (opts.line) ed.jumpToLine(opts.line);
  ed.fit();                 // 页面刚显示：先按当前剩余高度排一次
  requestAnimationFrame(() => {
    ed.fit();
    ed.syncGutter(true);
    if (opts.line) return;                                  // 定位行优先，别覆盖跳转后的位置
    if (keepTop) { ed.area.scrollTop = keepTop; ed.gutter.scrollTop = ed.area.scrollTop; }
  });
}

// Stable shared icon controls; toggling never rebuilds card headers.
function cardToggle(isOpen, onToggle) {
  return createCollapseButton(isOpen, onToggle);
}
const syncToggleBtn = (btn, isOpen) => syncCollapseButton(btn, isOpen);

PAGE_RENDER['page-tools'] = renderTools;

// 工具页「内核管理」折叠卡：与锚点管理、面板服务使用同一套卡头和展开交互。
// 内核管理页只在展开时渲染，收起后保留内容，避免重复刷新时打断下载等进行中操作。
function coreManagementCard() {
  const c = card();
  c.classList.add('core-management-card');
  const body = h('div', {});
  body.hidden = !toolsCoreOpen;
  let toggleBtn;
  const head = h('div', { class: 'card-head' }, h('h3', { text: '资源管理' }),
    (toggleBtn = cardToggle(toolsCoreOpen, () => setCoreOpen(!toolsCoreOpen))));
  const setCoreOpen = open => {
    toolsCoreOpen = !!open;
    head.style.marginBottom = toolsCoreOpen ? '' : '0';
    syncToggleBtn(toggleBtn, toolsCoreOpen);
    animateDynamicCollapseBody(body, toolsCoreOpen, () => {
      const content = body._collapseInner || body;
      if (toolsCoreOpen && !content.childElementCount) renderCore(content);
    });
  };
  head.style.marginBottom = toolsCoreOpen ? '' : '0';
  c.append(head, body);
  bindCollapsibleCard(c, head, body, toggleBtn, () => setCoreOpen(!toolsCoreOpen));
  if (toolsCoreOpen) renderCore(body);
  return c;
}

function renderTools(el) {
  // 工具页缓存：首次构建后秒开，后续切回不再重建长列表/编辑器/二维码
  // raw 引用 + 版本 + 远程态 任一变化才重建
  const _sig = `${state.moduleVersion||''}|${IS_REMOTE?1:0}|${state.cfgError||''}`;
  // 源码编辑器已搬进顶栏弹层（全局单例），本页不再镜像 state.raw：草稿变化只需
  // syncToolsDraft 就地刷新锚点面板，不必整页重建（省掉每次改配置后的整页重排）。
  if (el._toolsSig === _sig && el.childElementCount > 0 && !el._toolsForce) {
    // 轻量刷新：切回工具页时重新读取备份列表，包含刚保存生成的自动备份。
    if (el._reloadBackupList) void el._reloadBackupList();
    return;
  }
  if (el._toolsUnsub) el._toolsUnsub();
  if (el._backupSavedUnsub) el._backupSavedUnsub();
  el._toolsSig = _sig;
  el._toolsForce = false;
  el.innerHTML = '';


  // ---- 锚点可视化：只修改当前草稿，确认后面板与源码同步，保存负责落盘 ----
  // 面板里的定位/引用行走配置源码页（openSourceSheet），编辑则改草稿后立即同步
  const anchorCard = card();
  // 锚点卡：卡头（h3 + 开关）只建一次、绝不重建。
  // 之前每次展开都 anchorCard.innerHTML='' 整卡重建，正被按着的按钮节点先摘除再插回，
  // .btn:active 的下缩/恢复动画当场截断 —— 真机表现就是「这按钮按下去没反馈」。
  // 展开/收起只切卡体显隐；数量与新建按钮在展开卡体顶部，随卡体隐藏。
  const anchorBody = h('div', {});
  anchorBody.hidden = !toolsAnchorOpen;
  const anchorToggleBtn = cardToggle(toolsAnchorOpen, () => setAnchorOpen(!toolsAnchorOpen));
  // 新建按钮位于展开卡体的稳定工具栏；间接引用接到每次渲染生成的建表函数。
  let anchorCreateFn = null;
  const openCreateSheet = () => {
    if (!toolsAnchorOpen) setAnchorOpen(true);   // 收起时先展开：新锚点就出现在面板里
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (anchorCreateFn) anchorCreateFn();
      else ntoast('源码尚未通过 YAML 校验，先修复再新建锚点');
    }));
  };
  const anchorCount = h('h3', { class: 'anchor-count', text: '— 个锚点' });
  const anchorCreateBtn = h('button', { type: 'button', class: 'btn sm pri', text: '＋ 新建锚点', onclick: () => openCreateSheet() });
  const anchorToolbar = h('div', { class: 'card-head anchor-toolbar' }, anchorCount, anchorCreateBtn);
  const anchorHead = h('div', { class: 'card-head' }, h('h3', { text: '锚点管理' }), anchorToggleBtn);
  anchorHead.style.marginBottom = toolsAnchorOpen ? '' : '0';
  anchorCard.append(anchorHead, anchorBody);
  const setAnchorOpen = (v) => {
    toolsAnchorOpen = !!v;
    syncToggleBtn(anchorToggleBtn, toolsAnchorOpen);   // 文案/aria 立即翻
    anchorHead.style.marginBottom = toolsAnchorOpen ? '' : '0';
    if (toolsAnchorOpen) {
      // 先让按钮反馈落帧，再扫描 YAML 并从当前高度动画展开。
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (toolsAnchorOpen) animateDynamicCollapseBody(anchorBody, true, () => renderKeepScroll(renderAnchorBody));
      }));
    } else animateDynamicCollapseBody(anchorBody, false);
  };
  bindCollapsibleCard(anchorCard, anchorHead, anchorBody, anchorToggleBtn, () => setAnchorOpen(!toolsAnchorOpen));
  const renderAnchorBody = () => {
    anchorCreateFn = null;   // 校验失败时禁用新建，避免使用旧渲染的创建入口
    if (!toolsAnchorOpen) return;   // 收起不扫锚点（scanAnchorGraph 要整份解析 YAML）
    const body = anchorBody._collapseInner || anchorBody;
    body.innerHTML = '';
    body.append(anchorToolbar);
    anchorCreateBtn.disabled = !!state.cfgError;
    anchorCount.textContent = '— 个锚点';
    if (state.cfgError) {
      body.append(note('源码尚未通过 YAML 校验。修复后面板自动同步，错误源码不会写入文件。', 'danger'));
      return;
    }
    const graph = scanAnchorGraph(state.raw);
    anchorCount.textContent = `${graph.anchors.length} 个锚点`;
    const jumpTo = (ln) => {
      // 源码已搬进顶栏的配置源码页：定位前先把它打开，否则光标设在没挂进文档的
      // 文本域里（display:none / 已关闭），用户点了「定位/引用行」什么都看不到。
      openSourceSheet({ line: ln });
    };
    const actBtn = (text, fn, title) => h('button', { class: 'btn sm', text, title: title || '', style: 'padding:3px 8px;font-size:12px', onclick: (ev) => { ev.stopPropagation(); fn(); } });
    // 只更新源码/锚点区域，不销毁 textarea 或整页 DOM，避免丢焦点/滚动位置。
    const afterOp = () => {
      syncToolsDraft();
      if (toolsAnchorOpen && anchorBody.isConnected) animateDynamicCollapseBody(anchorBody, true);
    };
    // 取锚点定义所在的整块（定义行 + 所有缩进更深的子行；序列项从 '- ' 那行起算）
    const blockRange = (txt, ln, name = null) => {
      const ls = txt.split(/\r?\n/), offsets = [0];
      for (const m of txt.matchAll(/\r?\n/g)) offsets.push(m.index + m[0].length);
      const i = ln - 1;
      if (i < 0 || i >= ls.length) return null;
      const base = ls[i].match(/^[ \t]*/)[0].length;
      let end = i + 1;
      for (; end < ls.length; end++) {
        if (!ls[end].trim()) continue;
        if (ls[end].match(/^[ \t]*/)[0].length <= base) break;
      }
      // 跨行 flow 的闭括号可以与定义行同级；用解析器的真实值范围补足，
      // 不能把闭括号漏掉，或把后面的配置键吃进定义块。
      if (name) {
        const stack = [];
        try { jsyaml.load(txt, { listener(event, st) {
          if (event === 'open') stack.push(st.position);
          else {
            const from = stack.pop();
            if (st.anchor !== name || from < offsets[i] || from > offsets[i] + ls[i].length) return;
            let body = txt.slice(from, st.position), old;
            do { old = body; body = body.replace(/^\s+|^#[^\n]*(?:\n|$)|^&[^\s\[\]{},]+|^!<[^>]+>|^![^\s\[\]{},]+/, ''); } while (old !== body);
            if (/^[{\[]/.test(body)) end = Math.max(end, txt.slice(0, Math.min(st.position, txt.length)).split('\n').length);
          }
        } }); } catch (_) { /* 原文校验仍由共同草稿入口负责 */ }
      }
      while (end > i + 1 && !ls[end - 1].trim()) end--;
      const from = offsets[i], to = offsets[end - 1] + ls[end - 1].length;
      return { ls, i, end, base, from, to, text: txt.slice(from, to), eol: txt.includes('\r\n') ? '\r\n' : '\n' };
    };
    // 只替换目标块的字符范围；其余原文（包括 CRLF、空行、行尾空格）不经过 textarea。
    const applyBlockEdit = (ln, newBlock, name = null) => {
      flushSrcEditor();                 // 文本域里可能还有没进草稿的末尾输入
      if (!flushConfigSource()) return false;
      const r = blockRange(state.raw, ln, name);
      if (!r) { ntoast('定位不到该锚点所在行，请先重新加载'); return false; }
      let body = String(newBlock);
      if (!body.trim()) { ntoast('内容不能为空'); return false; }
      if (r.eol === '\r\n' && !body.includes('\r')) body = body.replace(/\n/g, '\r\n');
      return applyConfigDraft(state.raw.slice(0, r.from) + body + state.raw.slice(r.to));
    };
    const applyOpNow = (op) => {
      const a = srcArea();
      if (a && a.value !== state.raw && !applyConfigDraft(a.value)) return false;
      return commitConfigEdit(null, [op]);
    };
    // YAML 值 → 单行文本（可视化参数行的输入框内容）：null 留空，其余强制全 flow dump。
    // 注意 jsyaml 的 flowLevel 是「≥该层才用 flow」：0=全 flow（必须），99=全块式多行——
    // 多行进单行 input 后换行不可见（「enable: trueurl: …」），应用时解析报错或悄悄写坏。
    const yValText = v => (v === null || v === undefined) ? '' : jsyaml.dump(v, { lineWidth: -1, noRefs: true, flowLevel: 0 }).replace(/\n+$/, '').trim();
    // 多键值组合与非空序列才展开：映射给「键框 + 值框」成对行，序列给「每行一个值」。
    // 单值/纯文本/非法 YAML 没有结构可拆，值框内不再挂「展开」按钮（新建行的空值除外：
    // 那一行还不知道要填什么，留按钮让用户直接把首个键值对开在展开区里）。
    // 展开仍属本张表单；只回填参数框/预览，父层「加入待保存」才提交。
    let valueEditorId = 0;
    const valueKeyOrigins = new WeakMap();   // 键/列表项来源；null 表示明确新建，增删/改名仍保留对应原文
    // 展开只有一层：顶层值框可以展开成「键名 + 值」的行，展开区里的值框不再给「展开」——
    // 需要嵌套映射/列表就直接在那个值框里写 {…} / […]（YAML flow 语法，解析照旧）。
    // depth 语义：顶层参数行 = 0，展开区里的行 = 1，1 起一律不展开。
    const VALUE_DEPTH_MAX = 1;
    const attachValueExpander = (row, keyControl, input, removeButton, onInput, labelOf, depth = 0) => {
      const id = 'anc-values-' + (++valueEditorId);
      row.classList.add('anc-value-row');
      keyControl.classList.add('anc-value-key');
      input.classList.add('anc-value-input');
      if (removeButton) removeButton.classList.add('anc-value-remove');
      const caption = h('div', { class: 'anc-values-caption' });
      const addValueButton = h('button', { type: 'button', class: 'btn sm anc-values-new', text: '＋ 新建值', onclick: () => newValue() });
      const heading = h('div', { class: 'anc-values-head' }, caption);
      const actions = h('div', { class: 'anc-values-actions' }, addValueButton);
      const hint = h('div', { class: 'f-desc anc-values-hint' });
      const columns = h('div', { class: 'anc-map-columns', hidden: true, 'aria-hidden': 'true' },
        h('span', { text: '键名' }), h('span', { text: '值' }));
      const list = h('div', { class: 'anc-values-items' });
      const panel = h('div', { id, class: 'anc-values-panel', hidden: true, role: 'group' }, heading, hint, columns, list, actions);
      const error = h('div', { id: id + '-error', class: 'anc-values-error', hidden: true, role: 'status' });
      const toggle = h('button', { type: 'button', class: 'anc-values-toggle', 'aria-controls': id, 'aria-expanded': 'false', onclick: ev => toggleValues(ev) });
      row.append(panel, error);
      let seenRaw = null, parsed = null, encoded = '', parseError = '', children = null, childKind = '', opened = false, structureEdited = false, mapMode = false, childSerial = 0;
      const message = e => String((e && e.message) || e).split('\n')[0];
      const kindOf = value => Array.isArray(value) ? 'array'
        : Object.prototype.toString.call(value) === '[object Object]' ? 'map' : 'single';
      const entriesOf = value => Array.isArray(value) ? value.map((v, i) => [i, v])
        : kindOf(value) === 'map' ? Object.entries(value) : [];
      // 空集合/非法输入没有成对结构可拆；值框为空时的展开一律从「键框 + 值框」起步。
      const defaultKind = () => (!entriesOf(parsed).length && !parseError && canOpen()) ? 'map' : 'single';
      const viewKind = () => !parseError && entriesOf(parsed).length ? kindOf(parsed) : defaultKind();
      // 「多键值组合」= 真映射。单条目且值是空的映射不算：那是值框里敲了个冒号
      // （2000: → {2000: null}、timeout: → {timeout: null}），键还是数字，展开后只会给
      // 一行没法用的键名框。≥2 项（或单项已填值）才认为用户真的在写多键值。
      const isRealMap = value => {
        if (kindOf(value) !== 'map') return false;
        const keys = Object.keys(value);
        return keys.length >= 2 || (keys.length === 1 && keys[0] !== '__proto__' && value[keys[0]] != null);
      };
      // 序列（列表）一律可展开：展开区本来就支持「每行一个值」，元素是纯文本也行——
      // 模块配置里 &host 的 override-expr 就是一列 jq 表达式，之前按「元素须含映射」判定
      // 没有展开按钮，只能整行硬改。空序列不算可拆结构：跟 {a:} 一样在值框里直接补完。
      const isMultiKV = value => Array.isArray(value) ? value.length > 0 : isRealMap(value);
      // 展开只服务于能拆成结构化行的值：单值/纯文本/非法 YAML 没有键（行）可填，不给按钮，直接在值框里改。
      // 值框为空则恒给（哪怕只填了参数名、或填了半行键值对）——否则填完参数名就再也点不开展开区了。
      // 例外：展开区里的行（depth ≥ 1）一律不再往下套展开——每层新行都自带按钮的话，
      // 点一次生一层，会一路无限嵌下去。嵌套结构在值框里直接写 {…}（VALUE_DEPTH_MAX 封顶）。
      const blankNewPair = () => keyControl.tagName === 'INPUT'
        && !String(keyControl.value || '').trim() && !String(input.value || '').trim();
      const canOpen = () => {
        if (parseError || depth >= VALUE_DEPTH_MAX) return false;   // 只展开一层：更深的写在值框里
        if (isMultiKV(parsed)) return true;
        return keyControl.tagName === 'INPUT' && !String(input.value || '').trim()
          && !(depth > 0 && blankNewPair());
      };
      // 已经展开的行要留住按钮：展开区里刚填出「一项还没填值的键值对」（{onlykey: null}）
      // 按 canOpen 判定不算多键值组合，但此时把按钮和面板抽走会打断正在填的这一行。
      const canExpand = () => opened || canOpen();
      // 展开值与键名都用原生单行 input；不再量高或设置内滚动 textarea。
      const setError = msg => {
        error.textContent = msg || ''; error.hidden = !msg;
        input.setAttribute('aria-invalid', msg ? 'true' : 'false');
        input.setAttribute('aria-describedby', id + '-error');
      };
      const update = () => {
        const label = String(labelOf() || '参数'), expandable = canExpand();
        input.classList.toggle('anc-has-values', expandable);
        input.setAttribute('aria-label', label + ' 的 YAML 值');
        if (expandable) {
          if (toggle.parentNode !== row) row.insertBefore(toggle, removeButton || panel);
          syncCollapseButton(toggle, opened);
          toggle.setAttribute('aria-label', (opened ? '收起' : '展开') + label + ' 的完整值');
          toggle.title = toggle.getAttribute('aria-label');
        } else {
          toggle.remove(); opened = false;
          // 到深度上限时不静默变哑：说清为什么没有按钮（值框本身仍可写完整 {…}）。
          if (depth >= VALUE_DEPTH_MAX && !parseError && (isMultiKV(parsed) || blankNewPair()))
            input.setAttribute('aria-label', label + ' 的 YAML 值（展开区里的值不再往下嵌套，需要键值组合/列表请直接写 {…} 或 […]）');
        }
        panel.hidden = !opened;
        // 展开后即使还没填出合法值，也保持「键框 + 值框」那套行（按钮/列名不来回跳）。
        const kind = children ? childKind : (opened && mapMode ? 'map' : viewKind()), count = children && kind !== 'single' ? children.length : entriesOf(parsed).length;
        columns.hidden = kind !== 'map';
        caption.textContent = label + ' · ' + (kind === 'map' ? count + ' 个键值对' : kind === 'array' ? count + ' 个值' : '完整值');
        addValueButton.textContent = kind === 'map' ? '＋ 新建键值对' : '＋ 新建值';
        addValueButton.setAttribute('aria-label', '在 ' + label + ' 中新建' + (kind === 'map' ? '键值对' : '值'));
        hint.textContent = kind === 'map' ? '左框填键名、右框填值；「新建键值对」再加一对。特殊文本保留引号，空的新行不提交。'
          : '每行一个值；「新建值」追加一项。空的新行不提交。空字符串写两个单引号，空值写 null。';
        if (children && !children.length) {
          mapMode = kind === 'map';
          caption.textContent = label + ' · ' + (kind === 'array' ? '0 个值' : '0 个键值对');
          hint.textContent = kind === 'array' ? '填好值即成为第一项（可先把该行删掉）。'
            : '填好键名与值即成为第一项；键名或值为空的行不提交（可先把该行删掉）。';
        }
        // 末行还空着时「新建」不再追加、改为跳回那一行：在提示里说清楚，别让人以为按钮坏了。
        if (children && children.length && emptyNewRow(children[children.length - 1]))
          hint.textContent += '最后一行还空着，「' + addValueButton.textContent.trim() + '」会先跳到那一行。';
        panel.setAttribute('aria-label', label + ' 的完整值');
      };
      const notify = () => { read(); onInput(); };
      const appendValueRow = (key, value, fresh = false, originKey = key) => {
        const pair = childKind === 'map', label = pair ? (fresh ? '新键' : String(key)) : childKind === 'single' ? '值' : '值 ' + (children.length + 1);
        const inputId = id + '-item-' + (childSerial++);
        const name = pair ? h('input', { type: 'text', class: 'anc-map-key-input', value: fresh ? '' : yValText(String(key)),
          placeholder: '键名（YAML 文本）', 'aria-label': '键名 ' + label })
          : h('label', { class: 'anc-multi-label', for: inputId, text: label });
        const valueInput = h('input', { type: 'text', id: inputId, class: 'anc-multi-input',
          value: fresh ? '' : childKind === 'single' ? input.value : value == null ? 'null' : yValText(value),
          placeholder: fresh ? '新值：空字符串写两个单引号，空值写 null' : 'YAML 值' });
        const remove = h('button', { type: 'button', class: 'mini-btn anc-value-delete', text: '×',
          title: pair ? '删除该键值对' : '删除该值', onclick: () => deleteValue(child) });
        const childRow = h('div', { class: 'anc-value-child' + (pair ? ' anc-map-pair' : '') }, name, valueInput, remove);
        const child = { key, label, name, valueInput, remove, row: childRow, fresh, originKey: fresh ? null : originKey };
        // 键值行仍挂一个编辑器，但只用于值校验/读写（depth + 1 已到上限，不再给「展开」按钮）；
        // 这一行要填键值组合或列表，直接在值框里写 {…} / […]。
        child.editor = attachValueExpander(childRow, name, valueInput, remove, notify,
          () => pair ? name.value : child.label, depth + 1);
        if (pair) {
          child.keyInput = name;
          child.keyError = h('div', { id: inputId + '-key-error', class: 'anc-values-error anc-key-error', hidden: true, role: 'status' });
          name.setAttribute('aria-describedby', inputId + '-key-error');
          name.addEventListener('input', notify); name.addEventListener('change', notify);
          childRow.append(child.keyError);
        }
        children.push(child); list.append(childRow); return child;
      };
      const createChildren = (kind = viewKind(), value = kind === 'map' && parsed && entriesOf(parsed).length === 0 ? {} : parsed) => {
        list.innerHTML = ''; children = []; childKind = kind; structureEdited = false;
        const entries = kind === 'single' ? [[0, value]] : entriesOf(value);
        const origins = kind === 'map' || kind === 'array' ? valueKeyOrigins.get(value) : null;
        for (const [key, item] of entries) appendValueRow(key, item, false, origins && origins.has(key) ? origins.get(key) : key);
      };
      // 仅新建且完全未填写的行可忽略；原有空值保留，半填键值/非法值不能当成空行。
      const emptyNewRow = child => child.fresh && !child.editor.hasInput()
        && (!child.keyInput || !child.keyInput.value.trim());
      const refresh = () => {
        const raw = String(input.value || '');
        if (raw === seenRaw) return;
        seenRaw = raw;
        children = null; childKind = ''; structureEdited = false; list.innerHTML = ''; parseError = ''; encoded = '';
        try { parsed = raw.trim() === '' ? null : jsyaml.load(raw); encoded = yValText(parsed); }
        catch (e) { parsed = null; parseError = message(e); }
        if (opened && canOpen()) {
          try { createChildren(); } catch (e) { opened = false; children = null; parseError = message(e); }
        }
        update(); setError(parseError);
      };
      const read = () => {
        refresh();
        if (children) {
          const active = children.filter(child => !emptyNewRow(child));
          const values = [], keys = [], counts = new Map(), keyErrors = [];
          if (childKind === 'map') {
            for (const child of children) {
              child.keyError.textContent = ''; child.keyError.hidden = true;
              child.keyInput.setAttribute('aria-invalid', 'false');
            }
            for (const child of active) {
              let key, err = '';
              try {
                if (!child.keyInput.value.trim()) throw new Error('键名不能为空');
                key = jsyaml.load(child.keyInput.value);
                if (typeof key !== 'string') throw new Error('键名必须是 YAML 文本，数字等名称请加引号');
              } catch (e) { err = message(e); }
              keys.push(key); keyErrors.push(err);
              if (!err) counts.set(key, (counts.get(key) || 0) + 1);
            }
            active.forEach((child, i) => {
              if (!keyErrors[i] && counts.get(keys[i]) > 1) keyErrors[i] = '键名「' + keys[i] + '」重复';
              child.keyError.textContent = keyErrors[i]; child.keyError.hidden = !keyErrors[i];
              child.keyInput.setAttribute('aria-invalid', keyErrors[i] ? 'true' : 'false');
            });
            const err = keyErrors.find(Boolean);
            if (err) { setError(err); return { err }; }
          }
          for (let i = 0; i < active.length; i++) {
            const child = active[i], r = child.editor.read();
            const raw = String(child.valueInput.value || '');
            const commentOnly = raw.trim() && !raw.replace(/^\s*#[^\r\n]*/gm, '').trim();
            const issue = r.err || (child.fresh && (r.value === undefined || commentOnly) ? '新建值不能只有注释，请填写 YAML 值' : '');
            if (issue) { const err = (childKind === 'map' ? keys[i] : child.label) + '：' + issue; setError(err); return { err }; }
            values.push([childKind === 'map' ? keys[i] : child.key, r.value]);
          }
          // 兜底：childKind 只会是 map/array；'single' 已不可达（非键值组合不给展开），
          // 仍留一支防止历史形态走进来被 Object.fromEntries 悄悄吞掉。
          const value = childKind === 'single' ? (values.length ? values[0][1] : null)
            : childKind === 'array' ? values.map(x => x[1]) : Object.fromEntries(values);
          try {
            const next = yValText(value);
            if (parseError || next !== encoded) {
              input.value = next; seenRaw = next; encoded = next; parsed = value; parseError = '';
            }
            if (childKind === 'map' || (childKind === 'array' && Array.isArray(parsed))) {
              valueKeyOrigins.set(parsed, new Map(values.map((x, i) =>
                [childKind === 'map' ? x[0] : i, active[i].originKey])));
            }
          } catch (e) { const err = message(e); setError(err); return { err }; }
        } else if (parseError) { setError(parseError); return { err: parseError }; }
        setError(''); update(); return { value: parsed };
      };
      const newValue = () => {
        const r = read();
        if (r.err) { onInput(); ntoast('请先修正当前输入再新建：' + r.err, 3800); return; }
        const kind = kindOf(r.value) === 'single' ? (canOpen() ? 'map' : 'single') : kindOf(r.value);
        // 只有映射/序列两种形态：单值不再伪装成「一项列表」，展开按钮本来也就不给它。
        if (!children || (childKind === 'single' && children.length) || childKind !== kind) createChildren(kind, r.value);
        // 末行还空着就不再生新行：连点「新建」会一路堆出没有尽头的空值框（空行本来也不提交，
        // 只会把展开区撑成一片空白输入框）。改为把光标送回那一行，先填完再谈下一行。
        const pending = children.length ? children[children.length - 1] : null;
        if (pending && emptyNewRow(pending)) {
          opened = true; update();
          focusTextInput(pending.keyInput || pending.valueInput, { reveal: true });
          ntoast('最后一行还没填，先填完再新建', 2200);
          return;
        }
        const child = appendValueRow(childKind === 'map' ? '' : children.length, null, true);
        opened = true; update(); notify();
        // 与「＋ 添加参数」共用原生同步聚焦；新增值/键在本次按钮手势内即可输入。
        focusTextInput(child.keyInput || child.valueInput, { reveal: true });
      };
      const deleteValue = child => {
        refresh();
        const index = children ? children.indexOf(child) : -1;
        if (index < 0) return;   // 主框已改写后，不误删新的同位置条目
        children.splice(index, 1); child.row.remove(); structureEdited = true;
        if (childKind !== 'map') children.forEach((item, i) => {
          item.key = i; item.label = childKind === 'single' ? '值' : '值 ' + (i + 1);
          item.name.textContent = item.label;
        });
        // 删除非法项也可修复表单；不重建其他控件，不先拿旧合法值覆盖当前草稿。
        notify(); update();
      };
      const changed = () => { refresh(); onInput(); };
      input.addEventListener('input', changed);
      input.addEventListener('change', changed);
      const toggleValues = ev => {
        ev.stopPropagation(); refresh();
        if (!canOpen()) return;
        if (!opened) {
          // 重开时只在完整值的类型已变且输入合法后切展示形态；非法草稿原样保留。
          const r = children ? read() : null;
          const keepRows = children && childKind !== 'single' && (structureEdited || children.some(x => x.fresh));
          if (!children || (!r.err && !keepRows && childKind !== viewKind())) {
            try { createChildren(); }
            catch (e) { children = null; list.innerHTML = ''; setError('无法展开：' + message(e)); return; }
            mapMode = childKind === 'map';
            // 空框展开就是来填第一对的：直接铺好一行「键框 + 值框」，不用再多点一次「新建」。
            if (!children.length) appendValueRow(childKind === 'map' ? '' : children.length, null, true);
          }
        }
        if (!opened) mapMode = false;
        opened = !opened; update();
      };
      const hasInput = () => {
        const raw = String(input.value || '');
        if (raw !== seenRaw) return !!raw.trim();  // 主框的末次输入优先，哪怕事件尚未派发
        return !!raw.trim() || !!(children && children.some(x => x.editor.hasInput() || (x.keyInput && x.keyInput.value.trim())));
      };
      // 参数名只影响按钮显隐（值框空 → 恒可展开），不碰输入与草稿，父层预览另行同步。
      const editor = { read, hasInput, recompute: () => { update(); } };
      row._valueEditor = editor;
      refresh(); return editor;
    };
    const readValueRow = row => row && row._valueEditor
      ? { ...row._valueEditor.read(), hasInput: row._valueEditor.hasInput() } : { value: null, hasInput: false };

    const anchorEditSheet = (a) => {
      const d = a.defs[0];
      if (!d) { ntoast('该锚点没有定义行'); return; }
      const r = blockRange(state.raw, d.line, a.name);
      if (!r) { ntoast('定位不到定义块，请先「重新加载」'); return; }
      // 可视化解析：定义行须为「键: &名 …」且块体可独立解析；
      // 块内含外部 *引用（unidentified alias）等非自包含形态 → 仅文本模式
      const initialBlock = r.text;
      let layoutBlock = initialBlock;
      const parseViz = (block) => {
        const dm = block.split(/\r?\n/)[0].match(/^(\s*)(?:- )?([^:#]+?)\s*:\s*&([A-Za-z_][A-Za-z0-9_.\-]*)\s*([\s\S]*)$/);
        if (!dm || dm[3] !== a.name) return null;
        try {
          const o = jsyaml.load(block);
          if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
          const ko = jsyaml.load(dm[2] + ': 1');
          if (!ko || typeof ko !== 'object' || Array.isArray(ko)) return null;
          const key = Object.keys(ko)[0];
          if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(o, key)) return null;
          return { ind: dm[1].length, key, value: o[key] };
        } catch (e) { return null; }
      };
      let viz = parseViz(layoutBlock);
      // ---- 可视化区：预览与提交复用同一原文补丁，不用新建块的自动排版 ----
      const rowsBox = h('div', { style: 'display:flex;flex-direction:column;gap:8px' });
      const vBox = h('div', { style: 'display:flex;flex-direction:column;gap:8px' });
      const syncVizRef = { fn: null };
      // 参数名、参数值及展开项都沿用 h()/document 的同一个同步输入入口。
      const addVRow = (kFixed, kVal, vVal, focusK = false) => {
        const kIn = h('input', { type: 'text', value: kVal, readonly: !!kFixed, placeholder: kFixed ? '' : '参数名',
          style: 'flex:1;min-width:0' + (kFixed ? ';opacity:.7' : ''), spellcheck: false,
          autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
        const vIn = h('input', { type: 'text', value: vVal, placeholder: 'YAML 值', style: 'flex:1.4;min-width:0',
          spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
        const row = h('div', { class: 'anc-value-row' }, kIn, vIn,
          h('button', { class: 'mini-btn', text: '×', title: '删除该参数', onclick: () => { row.remove(); syncVizRef.fn && syncVizRef.fn(); } }));
        kIn.addEventListener('input', () => { row._valueEditor && row._valueEditor.recompute(); syncVizRef.fn && syncVizRef.fn(); });
        attachValueExpander(row, kIn, vIn, row.children[2], () => syncVizRef.fn && syncVizRef.fn(), () => kIn.value);
        rowsBox.append(row);   // 行只进 rowsBox：必须插在「＋ 添加参数」按钮行上方（曾 append 到 vBox 末尾 → 新行掉到按钮/诊断文字下方、预览卡片上方的文字区里）
        // Android WebView：点完「＋ 添加参数」在按钮手势内直接聚焦新参数名
        if (focusK) focusTextInput(kIn, { reveal: true });
      };
      const readViz = () => {
        const rows = [...rowsBox.children];   // rowsBox 里只有参数行，不再需要过滤按钮行/诊断行
        if (viz && viz.value && typeof viz.value === 'object' && !Array.isArray(viz.value)) {
          const out = {};
          for (const row of rows) {
            const k = (row.children[0].value || '').trim();
            const r = readValueRow(row);
            if (!k && !r.hasInput && !r.err) continue;       // 展开项也完全没填才是空行
            if (!k) return { err: '有参数没填参数名（把这一行删掉或补上）' };
            if (/[:#]/.test(k)) return { err: `参数名「${k}」不能含 : 或 #` };
            if (Object.prototype.hasOwnProperty.call(out, k)) return { err: `参数「${k}」重复` };
            if (r.err) return { err: `参数「${k}」的值不是合法 YAML：${r.err}` };
            out[k] = r.value;
          }
          return { value: out };
        }
        if (viz && Array.isArray(viz.value)) {
          const arr = [];
          for (const row of rows) {
            const r = readValueRow(row);
            if (r.err) return { err: '列表项不是合法 YAML：' + r.err };
            arr.push(r.value);
          }
          return { value: arr };
        }
        const r = readValueRow(rows[0]);
        return r.err ? { err: '值不是合法 YAML：' + r.err } : { value: r.value };
      };
      const vPrev = h('pre', { class: 'logbox', style: 'max-height:160px;margin:0', text: '' });
      const visualBlock = () => {
        const { value, err } = readViz();
        if (err) throw new Error(err);
        return patchAnchorDefBlock(layoutBlock, viz.key, value, jsyaml, valueKeyOrigins);
      };
      const syncViz = () => {
        try { vPrev.textContent = visualBlock(); }
        catch (e) { vPrev.textContent = '⚠ ' + e.message; }
      };
      syncVizRef.fn = syncViz;
      const isMap = viz && viz.value && typeof viz.value === 'object' && !Array.isArray(viz.value);
      const isArr = viz && Array.isArray(viz.value);
      const seedRows = () => {
        rowsBox.innerHTML = '';
        if (viz && viz.value && typeof viz.value === 'object' && !Array.isArray(viz.value)) Object.entries(viz.value).forEach(([k, v]) => addVRow(false, k, yValText(v)));
        else if (viz && Array.isArray(viz.value)) viz.value.forEach((v, i) => addVRow(true, '#' + i, yValText(v)));
        else if (viz) addVRow(true, '(值)', yValText(viz.value));
      };
      seedRows();
      if (viz) {
        vBox.append(rowsBox);   // 参数行容器置顶：行始终在「＋ 添加参数」按钮行上方
        // 展开规则等长串说明已按需求撤掉：按钮语义自明，误输入由展开区内的行内报错兜底
        if (isMap) vBox.append(h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
          h('button', { class: 'btn sm', text: '＋ 添加参数', onclick: () => { addVRow(false, '', '', true); syncViz(); } })));
        syncViz();
      }
      const vWrap = h('div', { style: 'margin-top:12px' }, vBox, h('div', { class: 'f-desc', style: 'margin:4px 0' }, '生成的块（应用前预览）：'), vPrev);
      // ---- 文本区（原有行为：整块 YAML 直接编辑，含 &名 本身） ----
      // 高度随内容自适应（统一规则），不再固定 12 行 + 180px 起步；
      // 长行软换行（.wrap），像 &host 这种整块一行的流式写法不再向右无限延伸
      const ta = h('textarea', { class: 'code-area wrap', spellcheck: false,
        autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off',
        style: 'width:100%;font-family:ui-monospace,monospace;font-size:12px;user-select:text' });
      ta.value = layoutBlock;
      const tBox = h('div', { style: 'margin-top:12px' }, ta);
      let mode = viz ? 'visual' : 'text';
      const textBlock = () => ta.value === layoutBlock.replace(/\r\n?/g, '\n') ? layoutBlock
        : (r.eol === '\r\n' ? ta.value.replace(/\n/g, '\r\n') : ta.value);
      const seg = viz ? segCtl([['visual', '可视化'], ['text', '文本']], 'visual', (v) => {
        if (v === mode) return;
        try {
          if (v === 'text') { layoutBlock = visualBlock(); ta.value = layoutBlock; }
          else {
            const block = textBlock(), next = parseViz(block);
            const shape = x => Array.isArray(x) ? 'seq' : x && typeof x === 'object' ? 'map' : 'scalar';
            if (!next || next.key !== viz.key || shape(next.value) !== shape(viz.value)) throw new Error('此文本无法转为当前可视化表单，请在文本模式提交；输入已保留');
            layoutBlock = block; viz = next; seedRows(); syncViz();
          }
          mode = v; vWrap.hidden = v !== 'visual'; tBox.hidden = v !== 'text';
        } catch (e) {
          ntoast(e.message, 4200);
          // segCtl 首个子元素是滑块 <i>：只对按钮切换选中态并同步滑块，否则选中态错位一位
          [...seg.querySelectorAll(':scope > button')].forEach((b, i) => b.classList.toggle('on', i === (mode === 'visual' ? 0 : 1)));
          segSync(seg);
        }
      }) : null;
      if (seg) seg.classList.add('anchor-mode-seg');
      // 初始显示状态必须显式设定：可视化模式隐藏文本区、纯文本模式隐藏（空的）可视化区。
      // 此前漏设 → 弹层一打开文本框就裸露在可视化区下方，切到「文本」再切回才消失。
      if (seg) tBox.hidden = true; else vWrap.hidden = true;
      const close = openSheet(`编辑 &${a.name} 定义块`,
        h('div', { class: 'note', text: `${d.path} · 第 ${d.line} 行起共 ${r.end - r.i} 行。应用前做整份 YAML 校验，${a.refs.length} 处引用不受影响。${viz ? '' : '（该块含外部 *引用或形态无法自动解析，仅提供文本模式）'}` }),
        seg,
        vWrap, tBox,
        h('div', { style: 'display:flex;gap:10px;margin-top:12px' },
          h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
          h('button', { class: 'btn block pri', text: '加入待保存', onclick: () => {
            let nextBlock;
            try { nextBlock = viz && !vWrap.hidden ? visualBlock() : textBlock(); }
            catch (e) { ntoast(e.message, 4200); return; }
            // 页外草稿可能令行号移动。按原定义重新定位；目标已变则拒绝旧表单覆盖。
            if (!flushConfigSource()) return;
            const live = scanAnchorGraph(state.raw).anchors.find(x => x.name === a.name);
            const matches = (live ? live.defs : []).map(x => ({ line: x.line, range: blockRange(state.raw, x.line, a.name) }))
              .filter(x => x.range && x.range.text === initialBlock);
            if (matches.length !== 1) { ntoast('该定义块已发生变化，请重新打开编辑，避免覆盖新内容', 4200); return; }
            if (!applyBlockEdit(matches[0].line, nextBlock, a.name)) return;
            close();
            afterOp();
          } })));
    };
    // 编辑单个引用行：可视化（换绑锚点 / 清除继承）↔ 文本（整行 YAML）
    const refEditSheet = (a, r) => {
      flushSrcEditor();
      const ls = sourceAreaValue().split('\n');
      const cur = ls[r.line - 1];
      if (cur === undefined) { ntoast('定位不到该引用行'); return; }
      // 可视化解析：本行恰好只引用 a.name 一个锚点，且是 `<<: *x` / `键: *x` 直接形态
      const viz = (() => {
        const names = [...cur.matchAll(/\*[A-Za-z_][A-Za-z0-9_.\-]*/g)].map(m => m[0].slice(1));
        if (names.length !== 1 || names[0] !== a.name) return null;
        const mMerge = cur.match(/^(\s*)<<\s*:\s*\*[A-Za-z_][A-Za-z0-9_.\-]*\s*(#.*)?$/);
        if (mMerge) return { kind: 'merge', ind: mMerge[1], cmt: mMerge[2] || '' };
        const mVal = cur.match(/^(\s*)([^:\s#][^:]*?)\s*:\s*\*[A-Za-z_][A-Za-z0-9_.\-]*\s*(#.*)?$/);
        if (mVal) return { kind: 'val', ind: mVal[1], key: mVal[2], cmt: mVal[3] || '' };
        return null;
      })();
      const allNames = scanAnchorGraph(state.raw).anchors.map(x => x.name);
      const sel = selectCtl(
        [['', viz && viz.kind === 'merge' ? '(不继承)' : '(选择锚点)']].concat(allNames.map(n => [n, n])),
        allNames.includes(a.name) ? a.name : '', { title: '选择锚点' });
      const vBox = h('div', { style: 'margin-top:12px' },
        h('div', { class: 'f-row' },
          h('div', { class: 'f-label' }, viz ? (viz.kind === 'merge' ? '继承锚点 <<:' : `字段 ${viz.key} 引用 *`) : '锚点引用',
            h('div', { class: 'f-desc', text: viz ? (viz.kind === 'merge' ? '改绑到其它锚点；选「(不继承)」则删除这一行' : '把 *引用 改绑到其它锚点') : '本行形态较复杂，请切「文本」编辑' })),
          h('div', { class: 'f-ctl' }, sel)));
      const tTa = h('textarea', { class: 'code-area wrap', spellcheck: false,
        value: cur, style: 'width:100%;font-family:ui-monospace,monospace;font-size:12px;user-select:text' });
      const tBox = h('div', { style: 'margin-top:12px' }, tTa);
      const seg = viz ? segCtl([['visual', '可视化'], ['text', '文本']], 'visual',
        (v) => { vBox.hidden = v !== 'visual'; tBox.hidden = v !== 'text'; }) : null;
      if (seg) seg.classList.add('anchor-mode-seg');
      // 初始显示状态与定义块弹层同理：可视化模式隐藏文本区，纯文本模式隐藏可视化区
      if (seg) tBox.hidden = true; else vBox.hidden = true;
      const close = openSheet(`编辑引用行 L${r.line}`,
        h('div', { class: 'note', text: `${r.path} · ${r.merge ? '<<: 合并继承' : '值引用'} ${a.name}${allNames.includes(a.name) ? '' : '（当前悬空，选一个已有锚点即修复）'}。可视化只改这一行；要改定义内容请用锚点项的「编辑」。${viz ? '' : '（本行形态较复杂，仅提供文本模式）'}` }),
        seg, vBox, tBox,
        h('div', { style: 'display:flex;gap:10px;margin-top:12px' },
          h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
          h('button', { class: 'btn block pri', text: '加入待保存', onclick: () => {
            if (viz && !vBox.hidden) {
              const nm = sel.value;
              if (viz.kind === 'merge' && !nm) {
                // 清除继承 = 删除整行（applyBlockEdit 不接受空块，这里内联同款整份校验）
                const next = [...ls.slice(0, r.line - 1), ...ls.slice(r.line)].join('\n');
                if (!applyConfigDraft(next)) return;
                close();
                afterOp();
                return;
              }
              if (!nm) { ntoast('请先选择锚点'); return; }
              const cmt = viz.cmt ? ' ' + viz.cmt : '';
              const nextLine = viz.kind === 'merge' ? viz.ind + '<<: *' + nm + cmt
                : viz.ind + viz.key + ': *' + nm + cmt;
              if (!applyBlockEdit(r.line, nextLine)) return;
            } else {
              if (!applyBlockEdit(r.line, tTa.value)) return;
            }
            close();
            afterOp();
          } })));
    };
    const anchorCreateSheet = () => {
      // 新建顶层定义块（如 代理合集: &providers {…}）：
      // 顶层条目名 + 锚点名 + 内容参数（键值对逐行可视化编辑）。
      // 「挂到已有条目」已下线：锚点定义统一为顶层块，已有条目的复用走 <<: 继承。
      const NAME_OK = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;

      // ---- 新建顶层定义块 ----
      const ntKeyIn = h('input', { type: 'text', placeholder: '顶层条目名，如 代理合集（配置里不能已有同名键）', style: 'width:100%', spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
      const ntNameIn = h('input', { type: 'text', placeholder: '锚点名，如 providers（供 <<: *providers 继承）', style: 'width:100%', spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
      const fieldsBox = h('div', { style: 'display:flex;flex-direction:column;gap:8px' });
      const ntPrev = h('pre', { class: 'logbox', style: 'max-height:170px;margin:0', text: '' });
      const ntReadFields = () => {
        const out = {};
        for (const row of fieldsBox.children) {
          const k = (row.children[0].value || '').trim();
          const r = readValueRow(row);
          if (!k && !r.hasInput && !r.err) continue;       // 不丢掉新参数展开中的未完成输入
          if (!k) return { err: '有参数没填参数名（把这一行删掉或补上）' };
          if (/[:#]/.test(k)) return { err: `参数名「${k}」不能含 : 或 #` };
          if (Object.prototype.hasOwnProperty.call(out, k)) return { err: `参数「${k}」重复` };
          if (r.err) return { err: `参数「${k}」的值不是合法 YAML：${r.err}` };
          out[k] = r.value;
        }
        return { obj: out };
      };
      const syncNewtopPreview = () => {
        const k = ntKeyIn.value.trim(), nm = ntNameIn.value.trim();
        const { obj, err } = ntReadFields();
        if (err) { ntPrev.textContent = '⚠ ' + err; return; }
        if (!k || !Object.keys(obj).length) { ntPrev.textContent = '（顶层条目名 + 至少一个内容参数后显示预览）'; return; }
        try {
          const dOpts = { lineWidth: -1, noRefs: true, sortKeys: false };
          const flow = jsyaml.dump({ [k]: obj }, { ...dOpts, flowLevel: 1 }).replace(/\n+$/, '');
          let d;
          if (!flow.includes('\n') && flow.length <= 160) {
            const m0 = flow.match(/^([^:]+):\s*/);
            d = m0 ? [m0[1] + ': &' + (nm || '…') + ' ' + flow.slice(m0[0].length)] : flow.split('\n');
          } else {
            const ds = jsyaml.dump({ [k]: obj }, dOpts).replace(/\n+$/, '').split('\n');
            const m0 = ds[0].match(/^([^:]+):(\s*)$/);
            d = m0 ? [m0[1] + ': &' + (nm || '…'), ...ds.slice(1)] : ds;
          }
          ntPrev.textContent = '# 点「加入待保存」后写入源码框（自动放文件头，供各处 <<: *引用）：\n' + d.join('\n');
        } catch (e) { ntPrev.textContent = '⚠ 预览失败：' + e.message; }
      };
      const addFieldRow = (key = '', value = '', focusK = false) => {
        const kIn = h('input', { type: 'text', value: key, placeholder: '参数名，如 interval', style: 'flex:1;min-width:0', spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
        const vIn = h('input', { type: 'text', value: value, placeholder: 'YAML 值：3600 / 文本 / {…} / […]', style: 'flex:1.4;min-width:0', spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
        const row = h('div', { class: 'anc-value-row' },
          kIn, vIn,
          h('button', { class: 'mini-btn', text: '×', title: '删除该参数', onclick: () => { row.remove(); syncNewtopPreview(); } }));
        kIn.addEventListener('input', () => { row._valueEditor && row._valueEditor.recompute(); syncNewtopPreview(); });
        attachValueExpander(row, kIn, vIn, row.children[2], syncNewtopPreview, () => kIn.value);
        fieldsBox.append(row);
        // 与定义块弹层同理：点完「＋ 添加参数」在按钮手势内直接聚焦新参数名
        if (focusK) focusTextInput(kIn, { reveal: true });
      };
      addFieldRow();
      ntKeyIn.addEventListener('input', syncNewtopPreview);
      ntNameIn.addEventListener('input', syncNewtopPreview);
      syncNewtopPreview();
      const newtopBox = h('div', {},
        h('div', { class: 'f-row' },
          h('div', { class: 'f-label' }, '顶层条目名', h('div', { class: 'f-desc', text: '配置顶层的一个新键（如 代理合集），确认后立即显示「条目名: &锚点名 …」' })),
          h('div', { class: 'f-ctl' }, ntKeyIn)),
        h('div', { class: 'f-row' }, h('div', { class: 'f-label' }, '锚点名'), h('div', { class: 'f-ctl' }, ntNameIn)),
        h('div', { class: 'f-row', style: 'align-items:flex-start' },
          h('div', { class: 'f-label' }, '内容参数', h('div', { class: 'f-desc', text: '锚点指向的键值对；值按 YAML 解析（数字/文本/{…}/[…]），含 : 的字符串请加引号。值为键值组合、列表或留空时值框带「展开」：映射逐对填「键名 + 值」，列表每行一个值；展开区里的值框不再往下展开，要嵌套就直接写 {…} 或 […]；单值直接在框里改' })),
          h('div', { class: 'f-ctl', style: 'width:100%' }, fieldsBox,
            h('div', { style: 'margin-top:8px' },
              h('button', { class: 'btn sm', text: '＋ 添加参数', onclick: () => { addFieldRow('', '', true); syncNewtopPreview(); } })))),
        h('div', {},
          h('div', { class: 'f-desc', style: 'margin:4px 0' }, '确认后显示的块：'),
          ntPrev));

      // ---- 弹层骨架 ----
      const close = openSheet('新建锚点',
        h('div', { class: 'note', text: '新建一个顶层定义块并逐项填参数。点「加入待保存」后立即显示在面板和源码，点顶部「保存」才写入文件。' }),
        newtopBox,
        h('div', { style: 'display:flex;gap:10px;margin-top:12px' },
          h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
          h('button', { class: 'btn block pri', text: '加入待保存', onclick: () => {
            // 所有配置确认统一提交草稿；不再保留「失败先排队，保存时再做」的分支。
            const a = srcArea();
            if (a && a.value !== state.raw && !applyConfigDraft(a.value)) return;
            const usedNames = scanAnchorGraph(state.raw).anchors.map(a => a.name);
            {
              const k = ntKeyIn.value.trim(), nm = ntNameIn.value.trim();
              if (!k) { ntoast('请填写顶层条目名'); return; }
              if (/[#:&*!|>%@\s`]/.test(k)) { ntoast('顶层条目名不能含空格或 : # & * 等 YAML 特殊符号'); return; }
              if (state.cfg && Object.prototype.hasOwnProperty.call(state.cfg, k)) { ntoast(`配置里已有顶层键「${k}」，请换个名`); return; }
              if (!NAME_OK.test(nm)) { ntoast('锚点名不合法：字母/下划线开头，可含 . - _'); return; }
              if (usedNames.includes(nm)) { ntoast(`&${nm} 已存在，请换个名（或用重命名）`); return; }
              const { obj, err } = ntReadFields();
              if (err) { ntoast(err, 3200); return; }
              if (!Object.keys(obj).length) { ntoast('至少填一个内容参数'); return; }
              // 源码文本级查重：同时拦截刚录入、尚未完成防抖校验的同名顶层键
              const kEsc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (sourceAreaValue().split('\n').some(l => new RegExp('^' + kEsc + '\\s*:(\\s|$|#)').test(l))) {
                ntoast(`配置编辑里已有顶层键「${k}」（可能来自未保存的手工编辑），请换个名`); return;
              }
              if (!commitConfigEdit(cfg => { cfg[k] = deepClone(obj); },
                [{ kind: 'newtop', key: k, anchor: nm, value: obj }])) return;
              close();
              afterOp();
            }
          } })));
    };
    anchorCreateFn = anchorCreateSheet;   // 挂给稳定工具栏的「＋ 新建锚点」
    if (!graph.anchors.length && !graph.danglers.length) {
      body.append(h('div', { class: 'empty', text: '配置里还没有 YAML 锚点；点「＋ 新建锚点」建顶层定义块，或去各面板编辑器的「YAML 锚点」区配继承/引用' }));
    }
    graph.anchors.forEach(a => {
      const refRows = a.refs.map(r => h('div', { class: 'anc-ref' },
        h('span', { class: 'anc-ref-kind', text: r.merge ? '继承' : '引用' }),
        h('span', { class: 'anc-ref-path', text: r.path, title: r.path, onclick: () => jumpTo(r.line) }),
        h('span', { class: 'anc-ln', text: 'L' + r.line, onclick: () => jumpTo(r.line) }),
        h('button', { class: 'anc-mini', text: '编辑', title: '编辑这一行引用（可视化/文本）', onclick: (ev) => { ev.stopPropagation(); refEditSheet(a, r); } })));
      body.append(h('div', { class: 'anc-item' },
        h('div', { class: 'anc-head' },
          h('code', { class: 'anc-name', text: '&' + a.name, title: '&' + a.name }),
          badge(a.defs.length > 1 ? `定义×${a.defs.length}` : '定义', a.defs.length > 1 ? 'r' : 'b'),
          badge(`继承 ${a.mergeCnt} · 引用 ${a.aliasCnt}`, (a.mergeCnt + a.aliasCnt) ? 'g' : '')),
        a.defs[0] ? h('div', { class: 'anc-def', onclick: () => jumpTo(a.defs[0].line) },
          h('span', { class: 'anc-def-path', text: a.defs[0].path, title: a.defs[0].path }),
          h('span', { class: 'anc-ln', text: 'L' + a.defs[0].line })) : null,
        refRows.length ? h('div', { class: 'anc-refs' }, ...refRows) : null,
        h('div', { class: 'anc-acts' },
          actBtn('定位', () => a.defs[0] && jumpTo(a.defs[0].line), '跳到定义行'),
          actBtn('编辑', () => anchorEditSheet(a), '可视化编辑该锚点的定义块（可切换为文本编辑）'),
          actBtn('改名', () => {
            // 输入框必须带标签行（与「＋新建锚点」同款 f-row），否则裸输入框和下面的说明块
            // 长得一样，用户分不清哪个能打字
            const nameIn = h('input', { type: 'text', value: a.name, placeholder: '新锚点名', style: 'width:100%',
              spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
            // 条目名（顶层键）：从定义行解析 `key: &名` 的 key；解析不出则只允许改 &名
            const curKey = (() => {
              const d = a.defs[0];
              if (!d) return null;
              const l = String(state.raw).split('\n')[d.line - 1] || '';
              const m = l.match(/^\s*(?:- )?(.+?):\s*&/);
              return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
            })();
            const keyIn = h('input', { type: 'text', value: curKey || '',
              placeholder: curKey ? '不改则保持当前' : '未能从定义行解析，请在源码框改',
              style: 'width:100%', spellcheck: false, autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off' });
            const close = openSheet(`重命名锚点 &${a.name}`,
              h('div', { class: 'note', text: `改名立即在面板与源码框生效（${a.refs.length} 处引用（<<: 与 *值）一并级联更新；条目名只改定义行的键、不动引用）；点顶部「配置已更改」栏「保存」写入文件` }),
              h('div', { class: 'f-row' },
                h('div', { class: 'f-label' }, '新锚点名', h('div', { class: 'f-desc', text: `当前 &${a.name}` })),
                h('div', { class: 'f-ctl' }, nameIn)),
              h('div', { class: 'f-row' },
                h('div', { class: 'f-label' }, '条目名（顶层键）', h('div', { class: 'f-desc', text: curKey ? `当前 ${curKey}；留空或不变则不改` : '定义行形态无法解析，请在源码框直接改' })),
                h('div', { class: 'f-ctl' }, keyIn)),
              h('div', { style: 'display:flex;gap:10px;margin-top:12px' },
                h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
                h('button', { class: 'btn block pri', text: '加入待保存', onclick: () => {
                  const nm = nameIn.value.trim();
                  const nk = keyIn.value.trim();
                  if (nm === a.name && nk === (curKey || '')) { close(); return; }   // 什么都没改
                  if (nm !== a.name) {
                    if (!/^[A-Za-z_][A-Za-z0-9_.\-]*$/.test(nm)) { ntoast('锚点名不合法'); return; }
                    if (graph.anchors.some(x => x.name === nm)) { ntoast(`&${nm} 已被占用`); return; }
                  }
                  let keyRename = null;
                  if (curKey && nk && nk !== curKey) {
                    // 键合法性用 YAML 往返探测：解析后键不变形才收（中文键如「代理合集」也合法）
                    let probeKey = null;
                    try {
                      const probe = jsyaml.load(nk + ': 1');
                      probeKey = probe && typeof probe === 'object' && !Array.isArray(probe) ? Object.keys(probe)[0] : null;
                    } catch (e) {}
                    if (probeKey !== nk) { ntoast('条目名不合法（YAML 解析会变形），请换一个'); return; }
                    if (state.cfg && Object.prototype.hasOwnProperty.call(state.cfg, nk)) { ntoast(`顶层键「${nk}」已存在，改后会出现重复键`); return; }
                    keyRename = { anchor: nm !== a.name ? nm : a.name, from: curKey, to: nk };
                  }
                  const op = { kind: 'global' };
                  if (nm !== a.name) op.rename = [[a.name, nm]];
                  if (keyRename) op.keyRename = [keyRename];
                  if (!op.rename && !op.keyRename) { close(); return; }
                  if (!applyOpNow(op)) return;
                  close();
                  afterOp();
                } })));
          }),
          actBtn('删除', () => {
            if (a.refs.length) { ntoast(`&${a.name} 还有 ${a.refs.length} 处引用，先迁走再删（可点引用行定位）`); return; }
            confirmSheet('删除锚点定义', `移除 &${a.name} 及其所在的顶层定义块（整块删干净，不留「条目名: 值」残块），面板和源码立即更新；只有该条目是 mihomo 配置段（mixed-port / dns / proxies 等）时才保留块体、仅摘 &名。点顶部「保存」才写入文件。`, '加入待保存', () => {
              const op = { kind: 'global', drop: [a.name] };
              if (!applyOpNow(op)) return;
              afterOp();
            }, '取消', true);
          }))));
    });
    graph.danglers.forEach(d => {
      body.append(h('div', { class: 'anc-item' },
        h('div', { class: 'anc-head' },
          h('code', { class: 'anc-name', text: '*' + d.name, title: '*' + d.name }), badge('悬空引用', 'r')),
        h('div', { class: 'anc-def', style: 'cursor:default' },
          h('span', { class: 'anc-def-path', text: `${d.refs.length} 处引用没有对应 &${d.name} 定义` })),
        h('div', { class: 'anc-refs' },
          ...d.refs.slice(0, 6).map(r => h('div', { class: 'anc-ref' },
            h('span', { class: 'anc-ref-kind', text: r.merge ? '继承' : '引用' }),
            h('span', { class: 'anc-ref-path', text: r.path, title: r.path, onclick: () => jumpTo(r.line) }),
            h('span', { class: 'anc-ln', text: 'L' + r.line, onclick: () => jumpTo(r.line) }),
            h('button', { class: 'anc-mini', text: '改', title: '编辑这一行悬空引用（可视化/文本）', onclick: (ev) => { ev.stopPropagation(); refEditSheet(d, r); } }))))));
    });
  };
  const syncToolsDraft = () => {
    syncSrcEditor();                                          // 配置源码页（全局单例）跟草稿对齐
    if (toolsAnchorOpen) renderKeepScroll(renderAnchorBody);   // 收起时不白扫锚点
  };
  // 内核管理展开后直接在本卡内显示完整管理页面，不再跳转子页。
  el.append(coreManagementCard());
  el.append(anchorCard);
  el._toolsUnsub = onConfigDraftChange(syncToolsDraft);
  syncToolsDraft();

  // 浏览器 / 热点共享设备访问
  el.append(webAccessCard());

  // 配置备份、操作耗时、界面日志：卡片展开时现读数据，确保每次打开都是最新结果。
  const makeLiveToolsCard = (title, isOpen, setOpen, loadLatest) => {
    const c = card(), body = h('div', {});
    let liveRefreshTimer = 0;
    let liveRefreshBusy = false;
    const stopLiveRefresh = () => { if (liveRefreshTimer) { clearInterval(liveRefreshTimer); liveRefreshTimer = 0; } };
    const startLiveRefresh = () => {
      stopLiveRefresh();
      liveRefreshTimer = setInterval(async () => {
        if (!isOpen() || liveRefreshBusy || document.hidden) return;
        liveRefreshBusy = true;
        try { await loadLatest(); } catch (_) {} finally { liveRefreshBusy = false; }
      }, title === '操作耗时' ? 2000 : 3000);
    };
    body.hidden = !isOpen();
    const toggle = cardToggle(isOpen(), () => setCardOpen(!isOpen()));
    const head = h('div', { class: 'card-head' }, h('h3', { text: title }), toggle);
    const setCardOpen = open => {
      setOpen(!!open);
      head.style.marginBottom = open ? '' : '0';
      syncToggleBtn(toggle, !!open);
      if (open) {
        stopLiveRefresh();
        // 先立即挂载内容，再用内容驱动的折叠动画；磁盘读取完成后高度随内容自然变化，
        // 不预先测量占位高度，避免异步更新后裁切。
        animateDynamicCollapseBody(body, true);
        void loadLatest().finally(() => { if (isOpen()) startLiveRefresh(); });
      } else {
        animateDynamicCollapseBody(body, false);
        stopLiveRefresh();
      }
    };
    head.style.marginBottom = isOpen() ? '' : '0';
    c.append(head, body);
    bindCollapsibleCard(c, head, body, toggle, () => setCardOpen(!isOpen()));
    return { card: c, body };
  };
  // 网络匹配与备份恢复卡片
  el.append(netMatchCard());
  const bk = card();
  const bkListBox = h('div', { class: 'logbox backup-list', style: 'max-height:220px', text: '正在加载备份列表…' });
  const isBackupName = name => /^(?:(?:自动|手动)备份|config)-\d{8}-\d{6}\.yaml$/.test(name);
  const restoreBackupFile = name => {
    if (!isBackupName(name)) { uiToast('备份文件名无效', 3000); return; }
    confirmSheet('恢复备份',
      `用「${name}」替换当前草稿？面板和源码立即更新，点顶部「保存」才覆盖文件；服务运行中将重启应用。`, '恢复', async () => {
        const r = await shell(`cat ${shq(`${WORKDIR}/backup/${name}`)}`);
        if (r.errno !== 0 || !(r.stdout || '').trim()) { uiToast('备份读取失败或内容为空', 3000); return; }
        if (applyConfigDraft(r.stdout, { resetTransparentMode: true })) uiToast('备份已加入草稿，点顶部「保存」应用；服务运行中将重启');
      });
  };
  const loadBackupList = async () => {
    const r = await shell(`ls -1t ${WORKDIR}/backup/ 2>/dev/null`);
    const files = String(r.stdout || '').split(/\r?\n/).map(x => x.trim()).filter(isBackupName);
    bkListBox.replaceChildren(...(files.length ? files.map(name => h('div', { class: 'backup-row' },
      h('code', { text: name }),
      h('div', { class: 'backup-row-actions' },
        h('button', { class: 'btn sm ok', text: '恢复', title: `恢复 ${name}`, onclick: () => restoreBackupFile(name) }),
        h('button', { class: 'btn sm danger', text: '删除', title: `删除 ${name}`, onclick: () => confirmSheet('删除备份', `确定删除「${name}」？此操作不可撤销。`, '删除', async () => {
          const del = await shell(`rm -f ${shq(`${WORKDIR}/backup/${name}`)}`);
          if (del.errno !== 0) { uiToast('删除备份失败', 3000); return; }
          uiToast('备份已删除'); await loadBackupList();
        }, '取消', true) }))))
      : [h('span', { text: '暂无备份（首次保存配置时会自动创建）' })]));
  };
  const manualBackupBtn = h('button', { class: 'btn sm', text: '备份', onclick: async () => {
    manualBackupBtn.disabled = true;
    try {
      const r = await shell(`mkdir -p ${shq(`${WORKDIR}/backup`)} && stamp=$(date +%Y%m%d-%H%M%S) && cp ${shq(CONFIG_PATH)} ${shq(`${WORKDIR}/backup/手动备份-`)}"$stamp".yaml`);
      if (r.errno !== 0) { uiToast('手动备份失败：' + (r.stderr || '读取当前配置失败'), 3600); return; }
      uiToast('手动备份已创建'); await loadBackupList();
    } finally { manualBackupBtn.disabled = false; }
  } });
  const bkRestore = h('button', { class: 'btn sm ok', text: '恢复最新备份', onclick: async () => {
    const r = await shell(`ls -1t ${WORKDIR}/backup/ 2>/dev/null`);
    const latest = String(r.stdout || '').split(/\r?\n/).map(x => x.trim()).find(isBackupName);
    if (latest) restoreBackupFile(latest);
    else uiToast('没有可恢复的备份', 3000);
  } });
  const DEFAULT_CFG = `${MODDIR}/data/config.yaml`;
  const bkDefault = h('button', { class: 'btn sm', text: '恢复默认配置', onclick: () => confirmSheet('恢复默认配置',
    '用模块内置默认配置替换当前草稿？现有节点 / 规则 / 订阅将被替换。\n面板和源码立即更新，点顶部「保存」才覆盖文件；服务运行中将重启应用，保存前可点「放弃」撤回。',
    '恢复默认', async () => {
      const r = await readText(DEFAULT_CFG);
      if (r.errno !== 0 || !(r.stdout || '').trim() || r.stdout.trim() === '__READ_FAIL__') {
        uiToast(`未找到默认配置：${DEFAULT_CFG}`, 3600); return;
      }
      if (applyConfigDraft(r.stdout, { resetTransparentMode: true })) uiToast('默认配置已加入草稿，点顶部「保存」应用；服务运行中将重启');
    }, '取消', true) });
  bk.append(h('div', { style: 'display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap' }, manualBackupBtn, bkRestore, bkDefault), bkListBox);
  const backupFold = makeLiveToolsCard('配置备份', () => toolsBackupOpen, v => { toolsBackupOpen = v; }, loadBackupList);
  backupFold.body.append(...bk.childNodes);
  el.append(backupFold.card);
  el._reloadBackupList = loadBackupList;
  const onConfigSaved = () => { if (toolsBackupOpen) void loadBackupList(); };
  window.addEventListener('mihomo-config-saved', onConfigSaved);
  el._backupSavedUnsub = () => window.removeEventListener('mihomo-config-saved', onConfigSaved);

  const actionTraceBox = h('pre', { class: 'logbox', tabindex: '0', title: '点击复制操作耗时', style: 'height:220px;max-height:220px;overflow:auto;white-space:pre-wrap;box-sizing:border-box;cursor:pointer', text: '点击读取最近一次启停/重启的阶段耗时（毫秒）。HTTP 往返耗时见下方界面日志。' });
  const copyActionTrace = async () => {
    await copyText(actionTraceBox.textContent);
    uiToast('操作耗时已复制');
  };
  actionTraceBox.addEventListener('click', () => { void copyActionTrace(); });
  actionTraceBox.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void copyActionTrace(); }
  });
  const actionTraceCard = card();
  const readActionTrace = async () => {
    const r = await cmdline('action-trace');
    actionTraceBox.textContent = String(r?.stdout || '').trim() || '暂无记录；请先在主页操作一次总开关或重启服务。';
  };
  actionTraceCard.append(actionTraceBox);
  const actionFold = makeLiveToolsCard('操作耗时', () => toolsActionTraceOpen, v => { toolsActionTraceOpen = v; }, readActionTrace);
  actionFold.body.append(...actionTraceCard.childNodes);
  el.append(actionFold.card);

  // 界面日志（排障用）：磁盘 run/webui.log 与浏览器缓存两处，任取其一都能看
  const lg = card();
  const lgBox = h('pre', { class: 'logbox', style: 'height:220px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;box-sizing:border-box',
    text: '展开卡片时自动加载最新日志。普通操作提示、调试信息、警告与错误都会记录；日志有容量上限，敏感内容会尽力脱敏。执行通道异常时仍保留浏览器本地记录。' });
  const loadLog = async () => {
    await flushUiLogNow();
    let disk = '';
    if (!DEMO) {
      const rd = await readText(`${WORKDIR}/run/webui.log`);
      const t = (rd && rd.stdout) || '';
      disk = t.includes('__READ_FAIL__') ? '' : t;
    }
    const mem = uiLogBuffer();
    const fails = uiLogDiskFailed();
    const parts = [];
    if (fails > 0) parts.push(`⚠ 有 ${fails} 条日志写不进磁盘（执行通道异常），下面「浏览器本地」一段仍然完整。`);
    parts.push(`----- 磁盘 ${WORKDIR}/run/webui.log -----`, disk.trim() || '(空 / 尚未生成)');
    parts.push('', '----- 浏览器本地留存 -----', mem.trim() || '(空)');
    lgBox.textContent = parts.join('\n');
  };
  lg.append(h('div', { class: 'tools-live-actions', style: 'display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;justify-content:flex-start' },
    h('button', { class: 'btn sm', text: '复制日志', onclick: async () => {
      await loadLog();
      await copyText(`【Mihomo Box 界面日志】\n模块: ${state.moduleVersion || '未知'}\nUA: ${navigator.userAgent}\n\n${lgBox.textContent}`);
      uiToast('已复制');
    } }),
    h('button', { class: 'btn sm danger', text: '清空日志', onclick: () => confirmSheet('清空界面日志', '将同时清除磁盘与浏览器本地留存的日志记录。', '清空', async () => {
      await clearUiLog();
      lgBox.textContent = '(已清空)';
      uiToast('已清空');
    }, '取消', true) }),
  ), lgBox);
  const logFold = makeLiveToolsCard('界面日志', () => toolsUiLogOpen, v => { toolsUiLogOpen = v; }, loadLog);
  logFold.body.append(...lg.childNodes);
  el.append(logFold.card);

  // 关于
  const about = card();
  about.append(
    h('div', { class: 'card-head' }, h('h3', { text: 'Mihomo Box' }), badge(state.moduleVersion || '未知', 'b')),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: 'mihomo 官方文档' }), h('span', { class: 'v', html: '<a href="https://wiki.metacubex.one/" target="_blank">wiki.metacubex.one</a>' })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: '官方内核' }), h('span', { class: 'v', html: '<a href="https://github.com/MetaCubeX/mihomo" target="_blank">MetaCubeX/mihomo</a>' })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: 'Smart+eBPF 内核' }), h('span', { class: 'v', html: '<a href="https://github.com/liuran001/mihomo" target="_blank">liuran001/mihomo</a>' })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: '钉钉直连内核' }), h('span', { class: 'v', html: '<a href="https://github.com/jieluojun/mihomo" target="_blank">jieluojun/mihomo</a>' })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: 'TG 频道' }), h('span', { class: 'v' }, h('a', { href: 'https://t.me/zxbjfsa', target: '_blank', rel: 'noopener noreferrer', text: '@zxbjfsa' }))),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: '配置路径' }), h('span', { class: 'v', text: CONFIG_PATH })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: '工作目录' }), h('span', { class: 'v', text: WORKDIR })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: '模块目录' }), h('span', { class: 'v', text: MODDIR })),
  );
  el.append(about);
}


// ============================================================
// 面板服务卡片
// 面板本身就是一套常驻 HTTP 服务（管理器跳转 + 浏览器共用同一份页面）。
// 本卡管理：远程访问范围（局域网可见 / 仅本机）、监听端口、访问令牌、
// 访问地址与二维码。服务常驻运行，不提供“关闭服务”——管理器界面依赖它。
// ============================================================

// 网卡名 → 人话。判断顺序有讲究：ap/热点类要排在 wlan 前面，
// 否则 ap0 之类会被 wlan 前缀规则抢走，显示成「Wi-Fi」误导用户。
function ifaceLabel(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'lo' || n === 'lo0')          return { text: '本机浏览器', icon: '📲', hot: false, local: true };
  if (/^(ap|softap|swlan|wlan1)/.test(n)) return { text: '手机热点', icon: '📶', hot: true };
  if (/^(wlan|wifi|wl)/.test(n))          return { text: 'Wi-Fi', icon: '📡', hot: false };
  if (/^(rndis|usb|ncm)/.test(n))         return { text: 'USB 网络共享', icon: '🔌', hot: true };
  if (/^(bt-pan|bnep)/.test(n))           return { text: '蓝牙共享', icon: '🅱', hot: true };
  if (/^(eth|enp|en)/.test(n))            return { text: '以太网', icon: '🖧', hot: false };
  if (/^(rmnet|ccmni|v4-rmnet|ppp)/.test(n)) return { text: '移动数据', icon: '📱', hot: false };
  if (/^(tun|utun|clash|meta)/.test(n))   return { text: '虚拟网卡（VPN/TUN）', icon: '🌀', hot: false };
  return { text: name, icon: '🔗', hot: false };
}

// 地址排序：热点 / Wi-Fi 这类真正能用的排前面，虚拟网卡与移动数据沉底
function addrRank(name) {
  const l = ifaceLabel(name);
  if (l.hot) return 0;
  if (l.local) return 2.5;                 // 本机地址排在真实网卡之后、虚拟/移动数据之前
  if (l.text === 'Wi-Fi' || l.text === '以太网') return 1;
  if (l.text.startsWith('虚拟') || l.text.startsWith('移动')) return 3;
  return 2;
}

function webAccessCard() {
  // 就地清理上一实例（重渲染场景）。旧方案是在 document.body 上挂 subtree MutationObserver——
  // 切页/日志流的每个 DOM 变动都要跑一遍回调，本身就成了全局帧税。
  if (webAccessDispose) { try { webAccessDispose(); } catch (e) { } }
  const c = card();
  const st = badge('读取中…', 'b');
  // 说明行按状态显隐：运行态不显示（状态徽标 + 地址列表自解释），
  // 未开启/异常态才出现（那里是唯一的解释文案位置）
  const hint = h('div', { class: 'note', style: 'margin-top:0' });
  hint.hidden = true;
  const portInput = h('input', { type: 'number', value: '55555', style: 'width:96px', min: '1', max: '65535' });
  const remoteBox = h('div', {});
  const authBox = h('div', {});
  const addrBox = h('div', {});
  const qrBox = h('div', { class: 'qr-box', hidden: true });
  const actionRow = h('div', { style: 'display:flex;gap:10px;margin-top:12px' });
  const subRow = h('div', { style: 'display:flex;gap:8px;margin-top:8px;flex-wrap:wrap' });

  let cur = null;
  let busy = false;            // 用户操作进行中：事件刷新让位，避免与之争抢执行桥
  let lastSig = '';       // 地址签名：内容没变就不重绘，避免事件刷新时闪烁

  // 二维码：给一条地址，弹出大图，另一台设备扫码直接进
  const showQr = (url) => {
    const svg = qrSvg(url, { size: 260 });
    openSheet('扫码访问',
      h('div', { style: 'display:flex;flex-direction:column;align-items:center;gap:12px;padding:4px 0 2px' },
        svg ? h('div', { class: 'qr-pane', html: svg })
            : h('div', { class: 'note warn', text: '地址过长，无法生成二维码，请直接复制链接' }),
        h('div', { style: 'font-size:12.5px;color:var(--text-3);text-align:center;word-break:break-all;font-family:ui-monospace,monospace', text: url }),
        h('div', { class: 'note', style: 'text-align:center', text: '用另一台设备的相机 / 浏览器扫码即可打开。' })),
      h('div', { style: 'display:flex;gap:10px;margin-top:14px' },
        h('button', { class: 'btn block', text: '复制链接', onclick: () => copyAddr(url) }),
        h('button', { class: 'btn block pri', text: '完成', onclick: () => closeSheet() })));
  };

  // 复制地址：无论走 clipboard API 还是 execCommand 回退，都明确给出 toast 反馈
  const copyAddr = async (url) => {
    const ok = await copyText(url);
    if (ok) uiToast('✅ 地址已复制：' + url, 2600);
    else uiToast('复制失败，请长按地址手动复制', 3200);
  };

  const renderAddrs = (j) => {
    addrBox.innerHTML = '';
    qrBox.innerHTML = '';
    qrBox.hidden = true;
    if (!j.running) return;

    const list = (j.urls || []).slice().sort((a, b) => addrRank(a.iface) - addrRank(b.iface));
    // 标题行只有灯 + 文案：自动扫描（事件 + 2 秒轮询）已恢复，不再需要手点刷新
    addrBox.append(h('div', { class: 'sec-cap' }, '访问地址',
      h('span', { class: 'scan-dot' }),
      h('span', { class: 'scan-tip', text: '网络变化自动刷新' })));
    if (j.bind === 'local') {
      addrBox.append(note('远程访问已关闭：服务仅监听 127.0.0.1，管理器与本机浏览器可用，局域网其他设备连不上。', 'warn'));
    }
    if (!list.length) {
      addrBox.append(note('未检测到任何可用地址，请确认服务是否正常运行。', 'warn'));
      return;
    }

    list.forEach((u) => {
      const lb = ifaceLabel(u.iface);
      // 本机回环给「打开」而不是二维码 —— 扫 127.0.0.1 到别的设备上是打不开的
      const act = lb.local
        ? h('button', { class: 'btn xs pri', text: '打开', onclick: (e) => { e.stopPropagation(); window.open(u.url, '_blank'); } })
        : h('button', { class: 'btn xs pri', text: '二维码', onclick: (e) => { e.stopPropagation(); showQr(u.url); } });
      const row = h('div', { class: 'addr-row' },
        h('div', { class: 'addr-ic', text: lb.icon }),
        h('div', { class: 'addr-main' },
          h('div', { class: 'addr-name' }, lb.text,
            lb.hot ? badge('共享设备可用', 'g') : null,
            lb.local ? badge('仅本设备', 'b') : null,
            h('span', { class: 'addr-if', text: u.iface })),
          h('div', { class: 'addr-url', text: 'http://' + u.ip + ':' + j.port + '/' })),
        h('div', { class: 'addr-acts' },
          h('button', { class: 'btn xs', text: '复制', onclick: (e) => { e.stopPropagation(); copyAddr(u.url); } }),
          act));
      row.onclick = () => (lb.local ? window.open(u.url, '_blank') : showQr(u.url));
      addrBox.append(row);
    });

    // 首选地址的二维码直接摊开，最常见用法（拿另一台设备扫）零点击完成。
    // 本机回环地址排除在外：扫过去别的设备根本连不上。
    const first = list.find(u => !ifaceLabel(u.iface).local);
    if (!first) {
      addrBox.append(note('目前只有本机地址可用 —— 连接 Wi-Fi 或打开手机热点后，供其他设备访问的地址会自动出现。', 'warn'));
      return;
    }
    const svg = qrSvg(first.url, { size: 168 });
    if (svg) {
      qrBox.hidden = false;
      qrBox.append(
        h('div', { class: 'qr-pane sm', html: svg }),
        h('div', { class: 'qr-side' },
          h('div', { class: 'qr-title', text: '扫码即可打开' }),
          h('div', { class: 'qr-sub', text: ifaceLabel(first.iface).text + ' · ' + first.ip + ':' + j.port }),
          h('div', { class: 'qr-sub', text: j.auth ? '链接内含访问令牌，扫码后无需再输入。' : '当前未启用令牌，扫码直接进入。' })));
    }
  };

  // ---- 远程访问：开关决定监听范围（服务本身常驻，关掉的只是局域网可见性） ----
  const renderRemote = (j) => {
    remoteBox.innerHTML = '';
    const on = j.bind !== 'local';
    const sw = switchCtl(on, async (v) => {
      busy = true;
      try {
        await cmdline('webui-remote ' + (v ? 'true' : 'false'));
        uiToast(v ? '已开启远程访问（局域网可进）' : '已关闭远程访问（仅本机）', 2600);
      } finally { busy = false; }
      refresh();
    });
    remoteBox.append(h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, '远程访问',
        h('div', { class: 'f-desc', text: on
          ? '监听 0.0.0.0：同一 Wi-Fi / 热点下的设备可用浏览器远程管理。请只在可信网络下开启。'
          : '仅监听 127.0.0.1：管理器与本机浏览器可用，局域网其他设备连不上。' })),
      h('div', { class: 'f-ctl' }, sw)));
  };

  // ---- 访问令牌：开关 + 自定义（默认关闭） ----
  const editToken = () => {
    const inp = h('input', { type: 'text', value: cur ? cur.token : '', placeholder: '4 位以上，字母/数字/-_.~',
      style: 'width:100%', spellcheck: false, autocapitalize: 'off', autocomplete: 'off' });
    openSheet('自定义访问令牌',
      h('div', { class: 'note', text: '设置一个便于手输的口令（默认为 mihomo）。修改后，已授权的浏览器需要用新令牌重新进入。' }),
      inp,
      h('div', { style: 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap' },
        h('button', { class: 'btn sm', text: '随机生成', onclick: async () => {
          await cmdline('webui-token-random'); closeSheet(); uiToast('已生成随机令牌'); refresh();
        } })),
      h('div', { style: 'display:flex;gap:10px;margin-top:14px' },
        h('button', { class: 'btn block', text: '取消', onclick: () => closeSheet() }),
        h('button', { class: 'btn block pri', text: '保存', onclick: async () => {
          const v = String(inp.value || '').trim();
          const r = await cmdline('webui-token-set ' + shq(v));
          const line = (r.stdout || r.stderr || '').split('\n').find(x => x.trim()) || '';
          if (/^ERR/.test(line)) { uiToast(line, 3600); return; }
          closeSheet(); uiToast('令牌已更新'); refresh();
        } })));
  };

  const renderAuth = (j) => {
    authBox.innerHTML = '';
    const sw = switchCtl(!!j.auth, async (v) => {
      await cmdline('webui-auth ' + (v ? 'true' : 'false'));
      uiToast(v ? '已启用访问令牌' : '已关闭访问令牌', 2600);
      refresh();
    });
    authBox.append(h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, '访问令牌',
        h('div', { class: 'f-desc', text: j.auth ? '需要令牌才能访问，链接与二维码已自动带上' : '默认关闭：同网段设备直接用 IP:端口 即可打开（开启后默认令牌 mihomo）' })),
      h('div', { class: 'f-ctl' }, sw)));
    if (j.auth) {
      authBox.append(h('div', { class: 'kv' },
        h('span', { class: 'k', text: '当前令牌' }),
        h('span', { class: 'v', style: 'display:flex;gap:8px;align-items:center;min-width:0' },
          h('span', { style: 'font-family:ui-monospace,monospace;word-break:break-all', text: j.token }),
          h('button', { class: 'btn xs', text: '修改', onclick: editToken }))));
    }
  };

  const render = (j) => {
    cur = j;
    actionRow.innerHTML = '';
    subRow.innerHTML = '';
    remoteBox.innerHTML = '';
    authBox.innerHTML = '';
    addrBox.innerHTML = '';
    qrBox.hidden = true;

    if (!j) {
      st.className = 'badge r'; st.textContent = '不可用';
      hint.hidden = false; hint.textContent = '无法读取服务状态，请稍后重试。';
      subRow.append(h('button', { class: 'btn sm', text: '重试', onclick: refresh }));
      return;
    }
    if (!j.httpd) {
      st.className = 'badge r'; st.textContent = '环境不支持';
      hint.hidden = false;
      hint.innerHTML = '未找到带 <b>httpd</b> 的 busybox。已自动查找 PATH、Magisk（/data/adb/magisk/busybox）、KernelSU、APatch 与 busybox-ndk 模块；都没有则请安装 Busybox 后重试。';
      subRow.append(h('button', { class: 'btn sm', text: '重新检测', onclick: refresh }));
      return;
    }

    renderRemote(j);
    renderAuth(j);

    if (j.running) {
      const localOnly = j.bind === 'local';
      st.className = 'badge g'; st.textContent = '运行中 · :' + j.port + (localOnly ? ' · 仅本机' : '');
      hint.hidden = true;   // 运行态说明已按需求去除：徽标（运行中·端口）+ 地址列表自解释
      // 重启：改端口/令牌后要生效，以及「更新模块后 httpd 还是旧进程」时手动重建。
      const restartBtn = h('button', { class: 'btn block', text: '⟳ 重启服务', onclick: async () => {
        restartBtn.disabled = true; restartBtn.textContent = '重启中…';
        busy = true;
        try {
          const r = await cmdline('webui-restart-json');
          const nj = parseJsonLoose(r && r.stdout);
          if (nj && nj.running) { uiToast('服务已重启'); lastSig = JSON.stringify(nj); render(nj); }
          else {
            const line = (r.stderr || r.stdout || '').split('\n').find(x => /^ERR/.test(x.trim())) || '';
            uiToast(line || '重启失败，请重试', 4000);
            await refresh();
          }
        } finally { busy = false; }
      } });
      actionRow.append(restartBtn);
      renderAddrs(j);
    } else {
      st.className = 'badge'; st.textContent = '未运行';
      hint.hidden = false;
      hint.textContent = '面板服务未在运行。管理器界面与浏览器访问都依赖它，点下面按钮拉起（开关监听通常也会自动拉起）。';
      const startBtn = h('button', { class: 'btn block pri', text: '▶ 启动面板服务', onclick: async () => {
        startBtn.disabled = true; startBtn.textContent = '正在启动…';
        busy = true;                       // 期间不让事件刷新插队
        try {
          // 用 -json 变体：启动 + 取状态一次往返完成，省掉一次执行桥调用。
          const r = await cmdline('webui-start-json');
          const j = parseJsonLoose(r && r.stdout);
          if (j && j.running) {
            uiToast('面板服务已启动');
            lastSig = JSON.stringify(j);
            if (j.port && document.activeElement !== portInput) portInput.value = j.port;
            render(j);                     // 直接用返回的状态渲染，无需再查一次
          } else {
            const line = (r.stderr || r.stdout || '').split('\n').find(x => /^ERR/.test(x.trim())) || '';
            uiToast(line || '启动失败，请重试', 4000);
            await refresh();
          }
        } finally { busy = false; }
      } });
      actionRow.append(startBtn);
    }
  };

  let statusRefreshPromise = null;
  const refresh = async () => {
    // Initial page entry can race the manager bridge/httpd becoming ready. A single
    // empty/truncated bridge response must not leave the card permanently marked
    // unavailable; retry transient invalid status payloads before showing an error.
    if (statusRefreshPromise) return statusRefreshPromise;
    statusRefreshPromise = (async () => {
      let result = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const r = await cmdline('webui-status');
          const j = parseJsonLoose(r && r.stdout);
          if (j && typeof j === 'object' && 'running' in j && 'httpd' in j && Number.isFinite(Number(j.port))) {
            result = j;
            break;
          }
        } catch (_) {}
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
      if (result) {
        if (result.port && document.activeElement !== portInput) portInput.value = result.port;
        lastSig = JSON.stringify(result);
        render(result);
      } else if (!cur) {
        // No previous known-good state: only now surface the unavailable message.
        render(null);
      }
      return result;
    })();
    try { return await statusRefreshPromise; }
    finally { statusRefreshPromise = null; }
  };

  // 状态刷新：打开卡片取一次；之后事件即时补取 + 可见时 2 秒轮询兜底，
  // 平时也可点「刷新」按钮。轮询只在盯着工具页看时才发桥调用（见下方守卫）。
  // 只有内容真的变了才重绘（否则二维码闪烁、按钮点不动）。
  const eventScan = async () => {
    if (document.visibilityState !== 'visible') return;
    if (!c.isConnected) return;
    if (document.getElementById('sheet') && !document.getElementById('sheet').hidden) return;
    if (document.getElementById('page-tools')?.hidden) return;   // 人不在工具页：事件压后
    if (userScrollingOrEditing()) return;   // 滚动/拖动/编辑中：让位给手势
    if (!cur || !cur.running) return;   // 服务未运行时没有任何可取
    if (busy) return;   // 用户正在执行操作时跳过本轮
    const r = await cmdline('webui-status');
    const j = parseJsonLoose(r && r.stdout);
    if (!j) return;
    const sig = JSON.stringify(j);
    if (sig === lastSig) return;
    lastSig = sig;
    if (j && j.port && document.activeElement !== portInput) portInput.value = j.port;
    render(j);
  };
  // 即时生效：热点开关、Wi-Fi 切换、页面回到前台时立即取一次，
  // 立即查一次 + 80/600ms 补两次（网卡 IP 刚分配时可能第一次还拿不到）。
  const triggerImmediateScan = () => {
    if (!c.isConnected || !cur || !cur.running) return;
    if (document.getElementById('page-tools')?.hidden) return;   // 人不在工具页：事件压后（回到页面时 onVis 会补取）
    if (busy) return;
    eventScan();
    setTimeout(eventScan, 80);
    setTimeout(eventScan, 600);
  };

  // 「应用」：先本地校验格式，再交给后端做占用检测（占用与否要看设备真实的 socket
  // 表，前端看不到），检测通过才落盘并重建服务。端口被占用时后端整段拒绝、设置
  // 保持不变，这里把输入框拨回当前端口，免得界面停在「看起来已经改好了」的假象。
  const portBtn = h('button', { class: 'btn xs', text: '应用', onclick: async () => {
    const v = String(portInput.value || '').trim();
    if (!/^\d{1,5}$/.test(v) || +v < 1 || +v > 65535) { uiToast('端口范围 1-65535，请填数字', 3200); return; }
    if (cur && String(cur.port) === v) { uiToast('端口未变更'); return; }
    if (busy) return;                     // 上一轮还没回来：不并发发同一条改端口命令
    busy = true;                          // 期间让位给本次操作（与事件刷新互斥）
    const btnText = portBtn.textContent;
    portBtn.disabled = true;
    portBtn.textContent = '检测中…';       // 后端要先看端口占用，慢设备上要等一下
    try {
      const r = await cmdline('webui-port ' + v);
      const line = (r.stdout || r.stderr || '').split('\n').find(x => x.trim()) || '';
      if (/^ERR/.test(line) || !line || (r.errno != null && r.errno !== 0 && !/^OK/.test(line))) {
        if (cur && cur.port) portInput.value = cur.port;   // 未生效：输入框回到真实值
        uiToast(/^ERR/.test(line) ? line : ('端口修改失败：' + (line || '无响应')), 4800);
        return;
      }
      const host = (typeof location !== 'undefined' && location.hostname) || '127.0.0.1';
      uiToast('端口已设为 ' + v + '，服务已重建。正在跳转…', 4000);
      // 端口换了 = 服务搬了家：当前页面还连着旧端口，后续请求会失败。
      // 延迟 1.2 秒让新 httpd 就绪后自动跳转到新端口，免得用户卡在旧端口的死页面上
      setTimeout(() => {
        try {
          if (typeof location !== 'undefined' && location.port && location.port !== v) {
            const newUrl = location.protocol + '//' + location.hostname + ':' + v + (location.pathname || '/') + location.search + location.hash;
            location.href = newUrl;
          }
        } catch (e) {}
      }, 1200);
    } finally {
      portBtn.disabled = false;
      portBtn.textContent = btnText;
      busy = false;
    }
  } });

  // 卡体收起时整体隐藏（与源码/锚点卡同构）；卡头常驻「标题 + 状态徽标 + 开关」，
  // 收起也始终看得到服务运行状态——内部刷新只动徽标与卡体内容，不碰卡头节点。
  const webBody = h('div', {},
    hint,
    h('div', { class: 'kv' }, h('span', { class: 'k', text: '监听端口' }),
      h('span', { class: 'v', style: 'display:flex;gap:8px;align-items:center' }, portInput, portBtn)),
    remoteBox,
    authBox,
    addrBox,
    qrBox,
    actionRow,
    subRow,
  );
  webBody.hidden = !toolsWebOpen;
  let webToggleBtn = null;
  const webHead = h('div', { class: 'card-head' }, h('h3', { text: '面板服务' }),
    h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-left:auto;justify-content:flex-end' }, st,
      (webToggleBtn = cardToggle(toolsWebOpen, () => setWebOpen(!toolsWebOpen)))));
  const setWebOpen = (v) => {
    toolsWebOpen = !!v;
    if (c.isConnected) animateDynamicCollapseBody(webBody, toolsWebOpen);
    else webBody.hidden = !toolsWebOpen;
    webHead.style.marginBottom = toolsWebOpen ? '' : '0';
    if (webToggleBtn) syncToggleBtn(webToggleBtn, toolsWebOpen);
  };
  setWebOpen(toolsWebOpen);
  c.append(webHead, webBody);
  bindCollapsibleCard(c, webHead, webBody, webToggleBtn, () => setWebOpen(!toolsWebOpen));
  refresh();
  // 自动扫描：事件（网络/可见性/切回前台）即时补取 + 可见时 2 秒轮询兜底。
  // 轮询是必需的：开/关热点这类网卡增减在 WebView 里不触发任何事件（不断网、
  // 不切连接类型），纯事件驱动等于没有自动刷新。eventScan 开头的守卫保证人
  // 不在工具页/滚屏/忙时一次桥调用都不发，只有盯着看时才每 2 秒查一次。
  const scanTimer = setInterval(() => { eventScan(); }, 2000);
  const onVis = () => { if (document.visibilityState === 'visible' && c.isConnected) triggerImmediateScan(); };
  const onNet = () => triggerImmediateScan();
  const onFocus = () => triggerImmediateScan();
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('online', onNet);
  window.addEventListener('offline', onNet);
  window.addEventListener('focus', onFocus);
  window.addEventListener('pageshow', onNet);
  // 部分浏览器热点开启会触发 connection 变化
  try {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn && conn.addEventListener) conn.addEventListener('change', onNet);
  } catch (e) {}
  webAccessDispose = () => {
    try { clearInterval(scanTimer); } catch (e) {}
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('online', onNet);
    window.removeEventListener('offline', onNet);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('pageshow', onNet);
    try {
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (conn && conn.removeEventListener) conn.removeEventListener('change', onNet);
    } catch (e) {}
    webAccessDispose = null;
  };
  return c;
}

// ============================================================
// 网络匹配卡片（根据当前 Wi-Fi / 移动数据自动启停内核服务）
// ============================================================
function netMatchCard() {
  const c = card();
  const st = badge('读取中…', 'b');
  const body = h('div', {});
  let curCfg = { enabled: false, on_match: 'start', on_mismatch: 'stop', log: false, rules: [] };
  let netStatus = null;
  let logBoxEl = null;
  let noteEl = null;

  const updateStatusBadge = () => {
    st.className = `badge ${curCfg.enabled ? 'g' : ''}`;
    st.textContent = curCfg.enabled ? (netStatus && netStatus.matched ? '已启用 · 匹配中' : '已启用 · 未匹配') : '未启用';
    if (noteEl && netStatus) {
      const netDesc = [
        netStatus.wifi ? `Wi-Fi (${netStatus.ssid || '已连接'}${netStatus.bssid ? ' · ' + netStatus.bssid : ''})` : null,
        netStatus.cellular ? `蜂窝数据 (SIM ${netStatus.sim || 1}${netStatus.mcc_mnc ? ' · ' + netStatus.mcc_mnc : ''})` : null,
      ].filter(Boolean).join(' + ') || '无网络连接';
      noteEl.textContent = `当前网络: ${netDesc} | 匹配状态: ${netStatus.matched ? '已命中条件' : '未命中条件'}`;
    }
  };

  const pollStatusOnly = async () => {
    if (!c.isConnected || document.visibilityState !== 'visible') return;
    if (document.getElementById('page-tools')?.hidden) return;
    try {
      const rSt = await cmdline('netmatch-status');
      const jSt = parseJsonLoose(rSt && rSt.stdout);
      if (jSt) {
        netStatus = jSt;
        updateStatusBadge();
      }
      if (curCfg.log && logBoxEl) {
        const rLog = await cmdline('netmatch-log');
        if (logBoxEl) logBoxEl.textContent = (rLog && rLog.stdout) || '暂无日志';
      }
    } catch (e) {}
  };

  const loadData = async () => {
    try {
      const [rCfg, rSt] = await Promise.all([
        cmdline('netmatch-get'),
        cmdline('netmatch-status'),
      ]);
      const jCfg = parseJsonLoose(rCfg && rCfg.stdout);
      if (jCfg) curCfg = { ...curCfg, ...jCfg };
      netStatus = parseJsonLoose(rSt && rSt.stdout);
      render();
    } catch (e) {
      st.className = 'badge r'; st.textContent = '读取失败';
    }
  };

  const saveConfig = async () => {
    try {
      await cmdline(`netmatch-set ${shq(JSON.stringify(curCfg))}`);
      uiToast('网络匹配设置已更新');
      await loadData();
    } catch (e) {
      uiToast('保存失败: ' + (e?.message || e), 3000);
    }
  };

  const render = () => {
    body.innerHTML = '';
    updateStatusBadge();

    // 1. 启用网络匹配
    const enableSw = switchCtl(!!curCfg.enabled, async (v) => {
      curCfg.enabled = !!v;
      render();
      await saveConfig();
    });
    body.append(h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, '启用网络匹配',
        h('div', { class: 'f-desc', text: '开启后根据当前网络类型/SSID/运营商自动启停内核' })),
      h('div', { class: 'f-ctl' }, enableSw)));

    // 2. 网络匹配时
    const onMatchSel = selectCtl([['start', '启用服务'], ['stop', '停止服务']], curCfg.on_match || 'start', { title: '网络匹配时' });
    onMatchSel.addEventListener('change', async () => {
      curCfg.on_match = onMatchSel.value;
      await saveConfig();
    });
    body.append(h('div', { class: 'f-row netmatch-action-row' },
      h('div', { class: 'f-label' }, '网络匹配时'),
      h('div', { class: 'f-ctl' }, onMatchSel)));

    // 3. 网络未匹配时
    const onMismatchSel = selectCtl([['stop', '停止服务'], ['start', '启用服务'], ['none', '不执行操作']], curCfg.on_mismatch || 'stop', { title: '网络未匹配时' });
    onMismatchSel.addEventListener('change', async () => {
      curCfg.on_mismatch = onMismatchSel.value;
      await saveConfig();
    });
    body.append(h('div', { class: 'f-row netmatch-action-row' },
      h('div', { class: 'f-label' }, '网络未匹配时'),
      h('div', { class: 'f-ctl' }, onMismatchSel)));

    // 4. 启用网络控制日志
    const logSw = switchCtl(!!curCfg.log, async (v) => {
      curCfg.log = !!v;
      render();
      await saveConfig();
    });
    body.append(h('div', { class: 'f-row' },
      h('div', { class: 'f-label' }, '启用网络控制日志',
        h('div', { class: 'f-desc', text: '在状态变更及启停动作触发时记录运行日志' })),
      h('div', { class: 'f-ctl' }, logSw)));

    // 5. 当前网络状态摘要
    const netDesc = [
      netStatus?.wifi ? `Wi-Fi (${netStatus.ssid || '已连接'}${netStatus.bssid ? ' · ' + netStatus.bssid : ''})` : null,
      netStatus?.cellular ? `蜂窝数据 (SIM ${netStatus.sim || 1}${netStatus.mcc_mnc ? ' · ' + netStatus.mcc_mnc : ''})` : null,
    ].filter(Boolean).join(' + ') || '无网络连接';
    noteEl = h('div', { class: 'note', style: 'margin: 8px 0', text: `当前网络: ${netDesc} | 匹配状态: ${netStatus?.matched ? '已命中条件' : '未命中条件'}` });
    body.append(noteEl);

    // 6. 网络匹配条件列表
    body.append(h('div', { class: 'sec-cap', style: 'margin-top:12px' }, '网络匹配条件'));
    const ruleList = h('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-bottom:10px' });
    const RULE_LABELS = {
      wifi: 'Wi-Fi (任意)',
      wifi_ssid: 'Wi-Fi SSID',
      wifi_bssid: 'Wi-Fi BSSID',
      cellular: '蜂窝数据',
      mcc_mnc: 'MCC+MNC',
      sim1: '卡1 蜂窝数据',
      sim2: '卡2 蜂窝数据',
    };

    if (!curCfg.rules || !curCfg.rules.length) {
      ruleList.append(h('div', { class: 'empty', text: '暂无匹配条件，点下方按钮添加' }));
    } else {
      curCfg.rules.forEach((r, idx) => {
        const item = h('div', { class: 'kv', style: 'padding:8px 12px;background:var(--bg-card);border:1px solid var(--border);border-radius:10px;align-items:center' },
          h('span', { class: 'k', style: 'font-weight:600', text: RULE_LABELS[r.type] || r.type }),
          h('span', { class: 'v', style: 'display:flex;align-items:center;gap:8px' },
            r.value ? h('span', { style: 'font-family:ui-monospace,monospace;color:var(--text-2)', text: r.value }) : null,
            h('button', { class: 'btn xs danger', text: '删除', onclick: async () => {
              curCfg.rules.splice(idx, 1);
              render();
              await saveConfig();
            } })
          ));
        ruleList.append(item);
      });
    }
    body.append(ruleList);

    // 7. 添加匹配条件按钮
    const addBtn = h('button', { class: 'btn block pri', text: '＋ 添加网络匹配条件', onclick: () => showAddSheet() });
    body.append(addBtn);

    // 8. 控制日志卡片
    if (curCfg.log) {
      const logCard = h('div', { style: 'margin-top:14px' });
      logBoxEl = h('pre', { class: 'logbox', style: 'max-height:140px', text: '加载中…' });
      const refreshLog = async () => {
        const res = await cmdline('netmatch-log');
        if (logBoxEl) logBoxEl.textContent = (res && res.stdout) || '暂无日志';
      };
      refreshLog();
      logCard.append(
        h('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px' },
          h('span', { style: 'font-size:13px;font-weight:600', text: '网络控制日志' }),
          h('div', { style: 'display:flex;gap:6px' },
            h('button', { class: 'btn sm', text: '刷新', onclick: refreshLog }),
            h('button', { class: 'btn sm', text: '清空', onclick: async () => {
              await cmdline('netmatch-clear-log');
              if (logBoxEl) logBoxEl.textContent = '暂无日志';
              uiToast('已清空控制日志');
            } })
          )
        ),
        logBoxEl
      );
      body.append(logCard);
    } else {
      logBoxEl = null;
    }
  };

  const showAddSheet = () => {
    const opts = [
      ['wifi', 'Wi-Fi (任意)'],
      ['wifi_ssid', 'Wi-Fi SSID'],
      ['wifi_bssid', 'Wi-Fi BSSID'],
      ['cellular', '蜂窝数据'],
      ['mcc_mnc', 'MCC+MNC'],
      ['sim1', '卡1 蜂窝数据'],
      ['sim2', '卡2 蜂窝数据'],
    ];

    const list = h('div', { class: 'optlist' });
    opts.forEach(([t, label]) => {
      const opt = h('div', { class: 'opt' },
        h('div', { class: 'li-main' },
          h('div', { class: 'li-title', text: label })));
      opt.onclick = () => {
        closeSheet();
        if (t === 'wifi_ssid') {
          promptValue('输入 Wi-Fi SSID', netStatus?.ssid || '', async (val) => {
            if (!val) return;
            curCfg.rules = curCfg.rules || [];
            curCfg.rules.push({ type: t, value: val });
            render();
            await saveConfig();
          });
        } else if (t === 'wifi_bssid') {
          promptValue('输入 Wi-Fi BSSID (MAC)', netStatus?.bssid || '', async (val) => {
            if (!val) return;
            curCfg.rules = curCfg.rules || [];
            curCfg.rules.push({ type: t, value: val });
            render();
            await saveConfig();
          });
        } else if (t === 'mcc_mnc') {
          promptValue('输入 MCC+MNC (如 46000)', netStatus?.mcc_mnc || '', async (val) => {
            if (!val) return;
            curCfg.rules = curCfg.rules || [];
            curCfg.rules.push({ type: t, value: val });
            render();
            await saveConfig();
          });
        } else {
          curCfg.rules = curCfg.rules || [];
          curCfg.rules.push({ type: t, value: '' });
          render();
          saveConfig();
        }
      };
      list.append(opt);
    });

    openSheet('添加网络匹配条件', list);
  };

  const promptValue = (title, defaultVal, onConfirm) => {
    const input = h('input', { type: 'text', value: defaultVal, style: 'width:100%;margin-top:8px', placeholder: '请输入值' });
    const close = openSheet(title,
      input,
      h('div', { style: 'display:flex;gap:10px;margin-top:14px' },
        h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
        h('button', { class: 'btn block pri', text: '确定', onclick: () => {
          const v = input.value.trim();
          close();
          onConfirm(v);
        } })
      )
    );
  };

  body.hidden = !toolsNetMatchOpen;
  let toggleBtn = null;
  const head = h('div', { class: 'card-head' }, h('h3', { text: '网络匹配' }),
    h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-left:auto;justify-content:flex-end' }, st,
      (toggleBtn = cardToggle(toolsNetMatchOpen, () => setOpen(!toolsNetMatchOpen)))));
  const setOpen = (v) => {
    toolsNetMatchOpen = !!v;
    if (c.isConnected) animateDynamicCollapseBody(body, toolsNetMatchOpen);
    else body.hidden = !toolsNetMatchOpen;
    head.style.marginBottom = toolsNetMatchOpen ? '' : '0';
    if (toggleBtn) syncToggleBtn(toggleBtn, toolsNetMatchOpen);
  };
  setOpen(toolsNetMatchOpen);
  c.append(head, body);
  bindCollapsibleCard(c, head, body, toggleBtn, () => setOpen(!toolsNetMatchOpen));
  loadData();

  const timer = setInterval(() => { pollStatusOnly(); }, 2500);
  const onNet = () => { pollStatusOnly(); };
  window.addEventListener('online', onNet);
  window.addEventListener('offline', onNet);
  document.addEventListener('visibilitychange', onNet);

  return c;
}

// 注册配置各页（含原分流子页）
PAGE_RENDER['page-config'] = renderConfigHub;
PAGE_RENDER['page-proxies'] = renderProxyPage;
PAGE_RENDER['page-core'] = renderCore;
PAGE_RENDER['page-c-general'] = renderGeneral;
PAGE_RENDER['page-c-dns'] = renderDns;
PAGE_RENDER['page-c-inbound'] = renderInbound;
PAGE_RENDER['page-c-ruleproviders'] = renderRuleProviders;
PAGE_RENDER['page-c-subrules'] = renderSubRules;
PAGE_RENDER['page-c-tunnels'] = renderTunnels;
PAGE_RENDER['page-c-ntp'] = renderNtp;
PAGE_RENDER['page-c-experimental'] = renderExperimental;
PAGE_RENDER['page-c-source'] = (el) => mountSrcPage(el);
PAGE_RENDER['page-c-sniff'] = renderSniff;
PAGE_RENDER['page-f-proxies'] = renderProxies;
PAGE_RENDER['page-f-subs'] = renderSubs;
PAGE_RENDER['page-f-groups'] = renderGroups;
PAGE_RENDER['page-f-rules'] = renderRules;

// ================= 启动 =================
// ============================================================
// 配置校验结果弹层
// 报错信息是要拿去搜索 / 贴给别人看的，所以：完整展示不截断、
// 可长按选中、并提供一键复制。
// ============================================================
function showTestResult(out) {
  const text = out || '无输出';
  const hasErr = /configuration file .* failed|ERR|error|panic/i.test(text);
  uiLog(hasErr ? 'error' : 'info', '配置校验结果', text);

  const box = h('div', { class: 'logbox dashboard-logbox config-test-logbox', style: 'margin-top:10px' });
  for (const line of text.split('\n')) {
    const level = /\bwarning|WARN/i.test(line) ? 'lv-warn'
      : /\berror|fatal|panic|ERR/i.test(line) ? 'lv-err'
      : /\bdebug/i.test(line) ? 'lv-debug' : 'lv-info';
    box.append(h('div', { class: level, text: line }));
  }
  const doCopy = async () => {
    const ok = await copyText(text);
    uiToast(ok ? '✅ 校验结果已复制' : '复制失败，请长按选中后手动复制', ok ? 2200 : 3200);
  };

  openSheet(hasErr ? '❌ 配置校验未通过' : '✅ 配置校验通过',
    h('div', { class: 'note', text: hasErr
      ? '内核拒绝了当前配置，可使用“复制结果”按钮复制完整输出。'
      : '内核已接受当前配置。' }),
    box,
    h('div', { style: 'display:flex;gap:10px;margin-top:14px' },
      h('button', { class: 'btn block', text: '📋 复制结果', onclick: doCopy }),
      h('button', { class: 'btn block pri', text: '知道了', onclick: () => closeSheet() })));
}

// ============================================================
// PWA：安装到桌面 / 主屏
//
// 注意 Service Worker 只在「安全上下文」可用：https 或 127.0.0.1/localhost。
// 用局域网 IP 走明文 http 打开时，浏览器不提供 SW，也就无法触发安装横幅
// （iOS Safari 例外，它靠「添加到主屏幕」手动完成，不依赖 SW）。
// 因此这里做能力检测，不能装时如实告诉用户原因，而不是给个点了没反应的按钮。
// ============================================================
let swReady = false;

function pwaSupported() {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && window.isSecureContext;
}

// ============================================================
// 刷入检测：每次刷入模块，customize.sh 都会把同一个指纹（版本戳.刷入时刻）写进
// 三处 —— ui/index.html 里全部 ?v=、ui/sw.js 的 INSTALL_STAMP、ui/install.stamp。
// 进页面时拿「磁盘最新戳」（install.stamp 直连网络、SW 不拦截）与「正在跑的这套
// 文件的戳」（自身 HTML 里 ?v=）比对：
//   相等 → 跑的已是最新，只同步本地记录，不清缓存、不重载；
//   不等 → 当前是缓存里的旧文件：清掉全部缓存并立即重载。
// 以前这里比的是 localStorage（上次见过的戳）—— fresh HTML + fresh JS 的常见情况
// 也会误判，内容画出来了才整页刷新 → 每次更新/重刷必闪一下。
// 现在重载只发生在真旧时，且 boot 在首帧内容绘制前就 await 确认：重载只会把静态
// 骨架重画一遍（像素相同，无感知），内容不再「先出来再闪没」。
// 管理器 WebView 不注册 Service Worker，这条检测是那边的唯一兜底，
// 因此浏览器与 WebView 两种环境都要跑（boot 里无条件调用）。
// ============================================================
const INSTALL_STAMP_KEY = 'mihomo-install-stamp';
// 两条重载路径（刷入指纹 / SW 接管）共用同一个「会话只重载一次」guard：
// 真旧时两条可能同时命中，分开记会连闪两次。
const STAMP_RELOAD_GUARD = 'mihomo-ver-reloaded';

// 正在跑的这套面板文件的刷入指纹：从自身 HTML 里资源 URL 的 ?v= 读
// （与诊断页「面板身份」同款取法）。读不到（远古包/结构变化）返回 ''，
// 调用方回落到 localStorage 旧逻辑。
function runningPanelStamp() {
  try {
    const el = document.querySelector('script[type=\"module\"], link[href*=\"style.css\"]');
    const u = (el && (el.src || el.href)) || '';
    const m = /[?&]v=([^&#]*)/.exec(u);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}

// 返回 true = 已触发重载（调用方应立即停止后续渲染）；false = 无事发生。
// 自身永不抛异常：任何失败都按「未知」处理，不打断正常使用。
async function checkInstallStamp() {
  try {
    const r = await fetch('install.stamp', { cache: 'no-store' });
    if (!r.ok) return false;                  // 包里没有指纹文件（老模块）→ 保持原行为
    const now = (await r.text()).trim();
    if (!now) return false;
    let old = null;
    try { old = localStorage.getItem(INSTALL_STAMP_KEY); } catch (e) { /* 存储不可用则跳过 */ }
    const running = runningPanelStamp();
    if (running ? running === now : old === now) {
      // 已是最新（远古包则以记录一致为准）：只把本地记录同步成最新
      if (old !== now) { try { localStorage.setItem(INSTALL_STAMP_KEY, now); } catch (e) {} }
      return false;
    }
    try { localStorage.setItem(INSTALL_STAMP_KEY, now); } catch (e) {}
    if (!running && old === null) return false;  // 远古包首次记录：本来就在跑当前版本
    // 真旧：旧缓存全部作废（SW 会在接管时按当前磁盘文件重建），立即重载
    if ('caches' in window) {
      const ks = await caches.keys();
      await Promise.all(ks.map(k => caches.delete(k)));
    }
    try {
      if (sessionStorage.getItem(STAMP_RELOAD_GUARD)) return false;   // 已重载过：渲染当前页，不循环
      sessionStorage.setItem(STAMP_RELOAD_GUARD, '1');
    } catch (e) { return false; }   // 存储不可用：跳过重载（无 guard 不敢重载，防无限循环）
    window.location.reload();
    return true;
  } catch (e) { /* 离线或拿不到指纹：什么都不做，不打断正常使用 */ return false; }
}

async function initPWA() {
  if (!IS_REMOTE) return;        // 演示模式无后端，不注册 SW
  if (!pwaSupported()) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js', { scope: '.' });
    swReady = true;
    // 新版本 SW 接管时按需刷新一次：接管 ≠ 当前页是旧的 —— 导航请求是网络优先 +
    // 子资源 URL 带刷入戳，在线时当前页必然已是最新，无脑重载就是每次更新必闪一下。
    // 这里复用刷入指纹的精确比对：真旧才清缓存重载（防循环 guard 在里面，与指纹路径共用一把）。
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      checkInstallStamp();
    });
    // 每次进页面都主动核对一次 SW 是否有新版（浏览器默认检查可能滞后）
    try { reg.update(); } catch (e) { /* 忽略：不影响主流程 */ }
  } catch (e) { swReady = false; }
}

// ============================================================
// 令牌输入页（浏览器远程访问）
// 设备端开启了令牌校验，而浏览器只输入了 IP:端口 时显示。
// 覆盖整屏，验证通过后即进入正常界面，不再走演示模式。
// ============================================================
function tokenGate(onPass) {
  let gate = document.getElementById('tokenGate');
  if (gate) { gate.hidden = false; return; }

  const inp = h('input', {
    type: 'password', placeholder: '请输入访问令牌', spellcheck: false,
    autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off',
    style: 'width:100%;text-align:center;font-family:ui-monospace,monospace;letter-spacing:1px',
  });
  const err = h('div', { class: 'note warn', hidden: true, style: 'margin-top:10px' });
  const btn = h('button', { class: 'btn block pri', style: 'margin-top:14px', text: '进入' });
  const eye = h('button', { class: 'btn xs', text: '👁 显示', onclick: () => {
    const on = inp.type === 'password';
    inp.type = on ? 'text' : 'password';
    eye.textContent = on ? '🙈 隐藏' : '👁 显示';
  } });

  const submit = async () => {
    const v = String(inp.value || '').trim();
    if (!v) { err.hidden = false; err.textContent = '请先输入令牌'; return; }
    btn.disabled = true; btn.textContent = '验证中…';
    setToken(v);
    const r = await probeAuth();
    btn.disabled = false; btn.textContent = '进入';
    if (r === 'ok') {
      gate.hidden = true;
      onPass && onPass();
      return;
    }
    setToken('');
    err.hidden = false;
    err.textContent = r === 'need-token' ? '令牌不正确，请检查后重试' : '无法连接到设备上的服务，请确认服务仍在运行';
    inp.select();
  };
  btn.onclick = submit;
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  gate = h('div', { class: 'gate', id: 'tokenGate' },
    h('div', { class: 'gate-card' },
      h('div', { class: 'gate-ic', text: '🔐' }),
      h('div', { class: 'gate-title', text: 'Mihomo Box' }),
      h('div', { class: 'gate-sub', text: '此设备已启用访问令牌，请输入后继续' }),
      inp,
      h('div', { style: 'display:flex;justify-content:flex-end;margin-top:8px' }, eye),
      err,
      btn));
  document.body.append(gate);
  focusTextInput(inp, { reveal: true });   // 自动聚焦不设重试；实际点按仍走统一手势入口
}

async function boot() {
  // 刷入指纹在任何渲染之前确认：跑的是缓存旧文件时立即重载 —— 重载发生在首帧
  // 内容绘制之前，用户只看到同一份静态骨架（无感知）。以前后台比对 + 延迟重载，
  // 内容画出来了才整页刷新 → 每次更新/重刷都闪一下。
  // 1200ms 超时兜底：弱网/离线 PWA 下指纹请求可能 hanging，不能卡住首屏 ——
  // 超时后先走正常启动，后台拿到结果后该重载照样重载（旧行为）。
  const stampDone = await Promise.race([
    checkInstallStamp().catch(() => false),
    new Promise(res => setTimeout(() => res('timeout'), 1200)),
  ]);
  if (stampDone === true) return;   // 已触发重载：后续渲染全是无用功，直接停
  mountSaveBar();
  installCloseOnEscape();   // 桌面端按 Esc 关掉最上面那层弹层
  applyTheme();

  // 首屏同步：顶栏+底栏与骨架同帧出现，避免内容等待数据时的白屏
  try {
    document.getElementById('pageTitle').textContent = '主页';
    document.getElementById('pageSubtitle').textContent = '内核运行状态';
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.page === 'page-dashboard'));
    pages.forEach(p => { p.hidden = p.id !== 'page-dashboard'; });
    current = 'page-dashboard';
    const dashEl = document.getElementById('page-dashboard');
    // 首屏直接绘制真实主页（加载中字段为「—」）；设备数据回来后由状态心跳整卡重绘
    if (dashEl && !dashEl.childElementCount) {
      try { renderDashboardKeepingScroll(dashEl); } catch (e) { uiLog('error', '主页首屏绘制失败: ' + (e && e.message)); }
    }
  } catch(e) {}

  if (IS_REMOTE) {
    // 桥随时可能因为「后来才开启令牌」而返回 401，届时再次弹出输入页
    setUnauthorizedHandler(() => tokenGate(() => window.location.reload()));
    initPWA();
  }
  // 沉浸式（仅管理器内）：管理器的 WebUI 默认给内容加系统栏内边距，页面到不了小白条下面，
  // 底栏因此比管理器自带的底栏高出一截，底部也留着一条白。开启 edge-to-edge 后页面画到系统栏下面，
  // 管理器会把系统栏高度注入为 --safe-area-inset-*，由 style.css 的 --sab / --sat 读取。
  // 状态栏颜色与图标没有桥接接口可设，由管理器的 Activity 决定，这里管不到。
  // 没有 ksu 对象（浏览器远程访问）就什么都不做，行为与之前一致。
  try {
    if (window.ksu && typeof window.ksu.enableEdgeToEdge === 'function') window.ksu.enableEdgeToEdge(true);
  } catch (_) { /* 桥异常时保持默认布局 */ }

  // 单次高效聚合拉取 boot-data（聚合状态、配置、版本、日志，省去 4 次连续或并发 bridge/CGI 往返）
  if (DEMO) {
    state.status = { running: 0, pid: '', core: 'liuran001', mode: 'rule', autostart: 'true', controller: '127.0.0.1:9090', config_exists: 1, liuran001_exists: 0, jieluojun_exists: 0, official_exists: 0, liuran001_ver: '', jieluojun_ver: '', official_ver: '', current_ver: '', uptime: '' };
    await loadConfig();
  } else {
    try {
      const bootR = await cmdline('boot-data');
      let bootJ = parseJsonLoose(bootR && bootR.stdout);
      if (!bootJ) {
        const bootR2 = await cmdline("boot-data 2>/dev/null | sed -n '/^{/,/^}/p'");
        bootJ = parseJsonLoose(bootR2 && bootR2.stdout);
      }
      if (bootJ && bootJ.status) {
        if (bootJ.module_version) state.moduleVersion = bootJ.module_version;
        state.status = bootJ.status;
        // 首屏已按这份状态绘制：同步记下签名，否则紧随其后的第一次 status 心跳会因为
        // lastStatusSig 仍是空串而判为「变化」，整卡重建一次——大按钮的液体波动画
        // 从 0 度重新开始（看起来就是「转一会儿又重置」），重建本身也会造成一次卡顿。
        lastStatusSig = statusSig(state.status);
        state.running = !!Number(bootJ.status.running);
        syncUpStart(state.status);
        // 首屏这一份状态也走同一套「CPU 补读」排程：以前只有 status 心跳里有，
        // 而进主页看到的第一份状态几乎都来自 boot-data —— 于是刚启动的内核在
        // 主页上要干等 2 秒资源轮询那一拍才出数字（「过好几秒才显示」的真正来源）。
        maybeScheduleCpuFill(bootJ.status);
        if (bootJ.config_b64) {
          const cfgText = b64ToUtf8(bootJ.config_b64);
          if (cfgText) applyConfigText(cfgText);
        }
        if (bootJ.logs_b64) {
          const logText = b64ToUtf8(bootJ.logs_b64);
          if (logText) {
            dashLogCache.text = logText;
            dashLogCache.at = Date.now();
          }
        }
        if (current === 'page-dashboard') rerenderCurrent();
      } else {
        const versionP = shell(`grep '^version=' "${MODDIR}/module.prop" 2>/dev/null | head -1 | cut -d= -f2`).then(r => {
          state.moduleVersion = (r.stdout || '').trim() || null;
        }).catch(() => { state.moduleVersion = null; });
        const statusP = refreshStatus();
        const configP = loadConfig();
        await Promise.all([statusP, configP, versionP]);
      }
    } catch (e) {
      const versionP = shell(`grep '^version=' "${MODDIR}/module.prop" 2>/dev/null | head -1 | cut -d= -f2`).then(r => {
        state.moduleVersion = (r.stdout || '').trim() || null;
      }).catch(() => { state.moduleVersion = null; });
      const statusP = refreshStatus();
      const configP = loadConfig();
      await Promise.all([statusP, configP, versionP]);
    }
  }

  // Probe direct controller access once; failure retains the existing bridge path.
  controller.prepare().then(c => uiLog('info', '控制器 API 首次探测', c ? 'HTTP 直连' : '执行桥转发'))
    .catch(e => uiLog('warn', '控制器 API 探测失败', e.message));
  startStatusLoop();
  startResourceLoop();   // CPU / 内存徽标每 2 秒刷新（见 startResourceLoop 注释）
  navPending = false;
  // 首屏 boot-data 已经画过主页时，这里不再无条件整卡重绘：内容代数（uiRev）没变说明
  // 落地的内容就是当前数据。否则第二次整卡重建会把正在转的主页大按钮（液体波）重新
  // 创建，动画从 0 度重来，并造成一次卡顿——进面板时「转一会儿重置、再卡一下」的来源。
  if (current === 'page-dashboard') {
    if (!pageIsFresh('page-dashboard')) rerenderCurrent();
  }
  else rerenderCurrentDeferred();

  // 主页渲染完成后，后台在空闲时预热构建内核页、工具页与代理页，
  // 用户切到对应 Tab 时直接呈现完整数据，无需等待重新加载！
  if (!DEMO) {
    const prewarmIdle = () => {
      for (const pid of ['page-core', 'page-tools', 'page-proxies']) {
        if (current !== 'page-dashboard') break;
        const sec = document.getElementById(pid);
        if (!sec || !PAGE_RENDER[pid] || pageIsFresh(pid)) continue;
        try {
          PAGE_RENDER[pid](sec);
          landedRev[pid] = uiRev();
          landedAt[pid] = Date.now();
        } catch (e) {
          console.warn('idle prewarm failed', pid, e);
        }
      }
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(prewarmIdle, { timeout: 800 });
    } else {
      setTimeout(prewarmIdle, 100);
    }
  }
}

// ---------- 底栏描边：按 KernelSU 的 GlassNavigationBar（miuix glass）描边算法逐像素绘制 ----------
// 原生是 AGSL 着色器（EdgeStrokeShader）：0.8dp 的贴边实线 + 1.2dp 的内侧法线高光。
// 玻璃底栏的 EdgePeak 是 Vertical：公式为 dot(n, L) * (-n.y)，上下两段弧都会被两路光照亮，
// 左右两侧的法线几乎不与光向相交，所以几乎不亮，左右对称。这里用同一套公式在 CPU 上算出一张透明度画布，
// 叠在底栏内侧（白色，按 alpha 叠加）。
// 参数取自 GlassEdgeStrokes.MiddleLight / MiddleDark；光向 = normalize(x-0.5, y-0.7, z)，强度 = 颜色 alpha。
const BAR_STROKE_PARAMS = {
  light: { a1: 0.5, a2: 0.3 },   // MiddleLight：主光 / 副光
  dark: { a1: 0.4, a2: 0.2 },    // MiddleDark
};
const BAR_STROKE_WIDTH = 0.8, BAR_STROKE_BEVEL = 1.2, BAR_STROKE_COLOR_A = 0.1;
const BAR_LIGHT1 = (() => { const x = 0.2 - 0.5, y = 0.5 - 0.7, l = Math.hypot(x, y); return [x / l, y / l, 0]; })();
const BAR_LIGHT2 = (() => { const x = 0.7 - 0.5, y = 0.8 - 0.7, l = Math.hypot(x, y); return [x / l, y / l, 0]; })();
function barSmoothstep(e0, e1, x) { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); }
// 圆角矩形符号距离（负数在内）：与 AGSL 的 roundedBoxSdf 一致
function barSdf(cx, cy, hx, hy, r) {
  const px = Math.abs(cx - hx), py = Math.abs(cy - hy);
  const dx = px - hx + r, dy = py - hy + r;
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - r;
}
// 内侧法线：与 AGSL 的 rimNormal 逐行对应
function barRimNormal(cx, cy, hx, hy, fx0, fy0, sdf, radius, inner) {
  const ox = cx - fx0, oy = cy - fy0;
  const fx = Math.abs(ox), fy = Math.abs(oy);
  const depth = barSmoothstep(-inner, 0, sdf);
  const pz = -Math.sqrt(Math.max(inner * inner - depth * depth, 0));
  const bevel = Math.max(radius, inner);
  let rx = Math.min(hx - bevel, fx), ry = Math.min(hy - bevel, fy);
  const tx = fx - rx, ty = fy - ry;
  const len = Math.hypot(tx, ty);
  const ux = len > 1e-4 ? tx / len : 0, uy = len > 1e-4 ? ty / len : 1;
  rx += ux * (bevel - inner); ry += uy * (bevel - inner);
  if (fx < rx || fy < ry) return [0, 0, -1];
  let nx = fx - rx, ny = fy - ry, nz = pz;
  const nl = Math.hypot(nx, ny, nz) || 1;
  nx = nx / nl * Math.sign(ox); ny = ny / nl * Math.sign(oy); nz = nz / nl;
  return [nx, ny, nz];
}
function renderTabbarStroke() {
  const bar = document.getElementById('tabbar');
  if (!bar) return;
  // 宽屏（>=1024px）底栏变成贴边的竖向侧栏，不是胶囊，不画这层描边
  const old = bar.querySelector(':scope > canvas.bar-stroke');
  if (window.matchMedia && window.matchMedia('(min-width: 1024px)').matches) {
    if (old) old.remove();
    return;
  }
  const w = bar.clientWidth, h = bar.clientHeight;
  if (!w || !h) return;
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const key = [w, h, dpr, dark].join('|');
  let cv = bar.querySelector(':scope > canvas.bar-stroke');
  if (!cv) {
    cv = document.createElement('canvas');
    cv.className = 'bar-stroke';
    cv.setAttribute('aria-hidden', 'true');
    bar.prepend(cv);
  }
  if (cv._key === key) return;
  cv._key = key;
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  cv.width = W; cv.height = H;
  cv.style.width = w + 'px'; cv.style.height = h + 'px';
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const img = ctx.createImageData(W, H);
  const data = img.data;
  const hx = w / 2, hy = h / 2;
  const fx0 = Math.floor(hx), fy0 = Math.floor(hy);
  const radius = Math.min(0.5 * Math.min(w, h), Math.min(hx, hy));   // 圆角 50% 取短边
  const band = Math.max(BAR_STROKE_WIDTH + 0.5, 0.75);                 // 原生 width = band + 0.5
  const inner = Math.max(BAR_STROKE_BEVEL + 0.5, 0.5);                 // 原生 inner = bevel + 0.5
  const pm = dark ? BAR_STROKE_PARAMS.dark : BAR_STROKE_PARAMS.light;
  const L1 = BAR_LIGHT1, L2 = BAR_LIGHT2;
  for (let py = 0; py < H; py++) {
    const cy = (py + 0.5) / dpr;
    for (let px = 0; px < W; px++) {
      const cx = (px + 0.5) / dpr;
      const idx = (py * W + px) * 4;
      const ax = Math.abs(cx - hx), ay = Math.abs(cy - hy);
      if (ax < hx - Math.max(radius, inner) && ay < hy - Math.max(radius, inner)) continue;   // 内部无边
      const sdf = barSdf(cx, cy, hx, hy, radius);
      const bandT = barSmoothstep(-band, -band + 1, sdf);
      let v = BAR_STROKE_COLOR_A * bandT * bandT;
      const n = barRimNormal(cx, cy, hx, hy, fx0, fy0, sdf, radius, inner);
      const d1 = n[0] * L1[0] + n[1] * L1[1] + n[2] * L1[2];
      const d2 = n[0] * L2[0] + n[1] * L2[1] + n[2] * L2[2];
      const lit1 = Math.min(1, Math.max(0, d1 * -n[1]));
      const lit2 = Math.min(1, Math.max(0, d2 * n[1]));
      v += pm.a1 * lit1 * lit1 + pm.a2 * lit2 * lit2;
      const coverage = Math.min(1, Math.max(0, 0.5 - sdf));
      const out = Math.min(1, Math.max(0, v * coverage));
      if (out <= 0) continue;
      data[idx] = 255; data[idx + 1] = 255; data[idx + 2] = 255;
      data[idx + 3] = Math.round(out * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}
(function initTabbarStroke() {
  const bar = document.getElementById('tabbar');
  if (!bar) return;
  renderTabbarStroke();
  if (window.ResizeObserver) new ResizeObserver(() => renderTabbarStroke()).observe(bar);
  window.addEventListener('resize', renderTabbarStroke);
  if (window.matchMedia) window.matchMedia('(min-width: 1024px)').addEventListener?.('change', renderTabbarStroke);
  new MutationObserver(() => renderTabbarStroke()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();

// ---------- 顶栏圆钮描边（仅圆钮）----------
// 与 KernelSU 的 GlassTopAppBarDefaults.buttonStroke → GlassEdgeStrokes.SmallLight / SmallDark 一致。
// 算法同 miuix 的 EdgeStrokeShader：0.8dp 贴边描边 + 1.2dp 内侧法线高光，两路光；参数取自 EdgeStroke.kt。
// 光向 = normalize(x-0.5, y-0.7, z)；强度 = 光的颜色 alpha。底栏的描边代码不在此处改动。
const BTN_STROKE = {
  light: { colorA: 0.05, pa: 0.6, p: [0.2, 0.5, 0], sa: 0.35, s: [0.5, 0.95, -0.5] },
  dark:  { colorA: 0.05, pa: 0.6, p: [0.2, 0.5, 0], sa: 0.25, s: [0.5, 0.95, -0.36] },
};
const BTN_WIDTH = 0.8, BTN_BEVEL = 1.2;
function btnLightDir(l) {
  const x = l[0] - 0.5, y = l[1] - 0.7, z = l[2];
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}
function btnSmoothstep(e0, e1, x) { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); }
function btnSdf(cx, cy, hx, hy, r) {
  const px = Math.abs(cx - hx), py = Math.abs(cy - hy);
  const dx = px - hx + r, dy = py - hy + r;
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - r;
}
function btnRimNormal(cx, cy, hx, hy, fx0, fy0, sdf, radius, inner) {
  const ox = cx - fx0, oy = cy - fy0;
  const fx = Math.abs(ox), fy = Math.abs(oy);
  const depth = btnSmoothstep(-inner, 0, sdf);
  const pz = -Math.sqrt(Math.max(inner * inner - depth * depth, 0));
  const bevel = Math.max(radius, inner);
  let rx = Math.min(hx - bevel, fx), ry = Math.min(hy - bevel, fy);
  const tx = fx - rx, ty = fy - ry;
  const len = Math.hypot(tx, ty);
  const ux = len > 1e-4 ? tx / len : 0, uy = len > 1e-4 ? ty / len : 1;
  rx += ux * (bevel - inner); ry += uy * (bevel - inner);
  if (fx < rx || fy < ry) return [0, 0, -1];
  const nx = fx - rx, ny = fy - ry;
  const nl = Math.hypot(nx, ny, pz) || 1;
  return [nx / nl * Math.sign(ox), ny / nl * Math.sign(oy), pz / nl];
}
function paintBtnStroke(el) {
  const w = el.clientWidth, h = el.clientHeight;
  if (!w || !h) return;
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const sp = BTN_STROKE[dark ? 'dark' : 'light'];
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const key = [w, h, dpr, dark].join('|');
  let cv = el.querySelector(':scope > canvas.glass-stroke');
  if (!cv) {
    cv = document.createElement('canvas');
    cv.className = 'glass-stroke';
    cv.setAttribute('aria-hidden', 'true');
    el.prepend(cv);
  }
  if (cv._key === key) return;
  cv._key = key;
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  cv.width = W; cv.height = H;
  cv.style.width = w + 'px'; cv.style.height = h + 'px';
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const img = ctx.createImageData(W, H);
  const data = img.data;
  const hx = w / 2, hy = h / 2;
  const fx0 = Math.floor(hx), fy0 = Math.floor(hy);
  const radius = Math.min(hx, hy);                  // 圆：圆角取半径
  const band = Math.max(BTN_WIDTH + 0.5, 0.75);
  const inner = Math.max(BTN_BEVEL + 0.5, 0.5);
  const L1 = btnLightDir(sp.p), L2 = btnLightDir(sp.s);
  for (let py = 0; py < H; py++) {
    const cy = (py + 0.5) / dpr;
    for (let px = 0; px < W; px++) {
      const cx = (px + 0.5) / dpr;
      const idx = (py * W + px) * 4;
      const ax = Math.abs(cx - hx), ay = Math.abs(cy - hy);
      if (ax < hx - Math.max(radius, inner) && ay < hy - Math.max(radius, inner)) continue;
      const sdf = btnSdf(cx, cy, hx, hy, radius);
      const bandT = btnSmoothstep(-band, -band + 1, sdf);
      let v = sp.colorA * bandT * bandT;
      const n = btnRimNormal(cx, cy, hx, hy, fx0, fy0, sdf, radius, inner);
      const d1 = n[0] * L1[0] + n[1] * L1[1] + n[2] * L1[2];
      const d2 = n[0] * L2[0] + n[1] * L2[1] + n[2] * L2[2];
      const lit1 = Math.min(1, Math.max(0, d1 * -n[1]));
      const lit2 = Math.min(1, Math.max(0, d2 * n[1]));
      v += sp.pa * lit1 * lit1 + sp.sa * lit2 * lit2;
      const coverage = Math.min(1, Math.max(0, 0.5 - sdf));
      const out = Math.min(1, Math.max(0, v * coverage));
      if (out <= 0) continue;
      data[idx] = 255; data[idx + 1] = 255; data[idx + 2] = 255;
      data[idx + 3] = Math.round(out * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}
let appbarBtnRaf = 0;
function renderAppbarBtnStrokes() {
  if (appbarBtnRaf) return;
  appbarBtnRaf = requestAnimationFrame(() => {
    appbarBtnRaf = 0;
    document.querySelectorAll('#appbar .icon-btn, #appbar .back-btn').forEach(paintBtnStroke);
  });
}
(function initAppbarBtnStrokes() {
  renderAppbarBtnStrokes();
  window.addEventListener('resize', renderAppbarBtnStrokes);
  new MutationObserver(() => renderAppbarBtnStrokes())
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  const appbar = document.getElementById('appbar');
  if (appbar) {
    // 页面切换会替换顶栏按钮：子节点变化时重画；canvas 自己的插入由尺寸缓存挡住，不会循环
    new MutationObserver((muts) => {
      if (muts.some(m => !(m.target && m.target.tagName === 'CANVAS'))) renderAppbarBtnStrokes();
    }).observe(appbar, { childList: true, subtree: true });
  }
})();

// ================= 外观弹窗：长按顶栏主题按钮 =================
// 长按主题按钮（约 480ms）弹出居中的纯模糊弹窗，与代理页「显示选项」菜单同一质感。
// 功能：上传自定义背景、调节卡片透明度。设置保存在本机 localStorage：
//   ui.customBg —— 压缩后的 JPEG dataURL（最长边 1280px）；ui.cardAlpha —— 30–100 的整数；
//   ui.glassBlur —— 毛玻璃强度 10–40 的整数（px），默认 40；添加自定义背景后，所有毛玻璃表面自动生效；
//   ui.otherAlpha —— 其它透明度 30–100 的整数，默认 100，作用于卡内小块的底色（有无背景图都生效，与卡片透明度一样）。
const UI_KEYS = { bg: 'ui.customBg', alpha: 'ui.cardAlpha', glass: 'ui.glassBlur', other: 'ui.otherAlpha' };
const CARD_ALPHA_MIN = 30;
const OTHER_ALPHA_MIN = 30;
const GLASS_BLUR_MIN = 10;
const GLASS_BLUR_MAX = 40;
const GLASS_BLUR_DEFAULT = 40;
const customBgEl = h('div', { id: 'customBg', 'aria-hidden': 'true' });
document.body.append(customBgEl);

function readCardAlpha() {
  let v = 100;
  try { v = parseInt(localStorage.getItem(UI_KEYS.alpha), 10); } catch (_) {}
  return Number.isFinite(v) ? Math.min(100, Math.max(CARD_ALPHA_MIN, v)) : 100;
}
function applyCardAlpha(v) {
  // 所有纯色背景（卡片、弹窗、底栏等）都乘这个透明度；100% 时与原样式一致
  document.documentElement.style.setProperty('--card-alpha', (v / 100).toFixed(2));
}
function readOtherAlpha() {
  let v = 100;
  try { v = parseInt(localStorage.getItem(UI_KEYS.other), 10); } catch (_) {}
  return Number.isFinite(v) ? Math.min(100, Math.max(OTHER_ALPHA_MIN, v)) : 100;
}
function applyOtherAlpha(v) {
  // 卡内小块的底色（有无背景图都生效）；与卡片透明度分开
  document.documentElement.style.setProperty('--other-alpha', (v / 100).toFixed(2));
}
function readGlassBlur() {
  let v = GLASS_BLUR_DEFAULT;
  try { v = parseInt(localStorage.getItem(UI_KEYS.glass), 10); } catch (_) {}
  return Number.isFinite(v) ? Math.min(GLASS_BLUR_MAX, Math.max(GLASS_BLUR_MIN, v)) : GLASS_BLUR_DEFAULT;
}
function applyGlassBlur(v) {
  // 所有纯模糊表面（顶栏、菜单、查找面板、弹窗、自定义背景下的卡内小块与输入框）共用这个模糊半径
  document.documentElement.style.setProperty('--glass-strength', v + 'px');
}
function applyCustomBg(dataUrl) {
  const root = document.documentElement;
  if (dataUrl) {
    customBgEl.style.backgroundImage = `url("${dataUrl}")`;
    root.setAttribute('data-custom-bg', '');
  } else {
    customBgEl.style.backgroundImage = '';
    root.removeAttribute('data-custom-bg');
  }
}
(function restoreAppearance() {
  let bg = null;
  try { bg = localStorage.getItem(UI_KEYS.bg); } catch (_) {}
  applyCustomBg(bg);
  applyCardAlpha(readCardAlpha());
  applyGlassBlur(readGlassBlur());
  applyOtherAlpha(readOtherAlpha());
})();

// 把用户选的图压成最长边 1280px 的 JPEG，控制 localStorage 占用；透明区域先铺白底
function compressBgImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const max = 1280;
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight, 1));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(img.naturalWidth * k));
      cv.height = Math.max(1, Math.round(img.naturalHeight * k));
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      resolve(cv.toDataURL('image/jpeg', 0.86));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
}

let themePop = null;
let themePopListening = false;
let themeLongFired = false;
let themePressTimer = 0;
let themePressAt = 0;

function onThemePopDown(ev) {
  if (!themePop || themePop.hidden) return;
  if (themePop.contains(ev.target) || themeBtn.contains(ev.target)) return;
  closeThemePop();
}
function onThemePopKey(ev) { if (ev.key === 'Escape') closeThemePop(); }

function buildThemePop() {
  const fileInput = h('input', { type: 'file', accept: 'image/*', hidden: true, 'aria-label': '选择背景图片' });
  const pickBtn = h('button', { type: 'button', class: 'theme-pop-btn', text: '选择图片', onclick: () => fileInput.click() });
  const resetBtn = h('button', { type: 'button', class: 'theme-pop-btn', text: '恢复默认', onclick: () => {
    try { localStorage.removeItem(UI_KEYS.bg); } catch (_) {}
    applyCustomBg(null);
    uiToast('已恢复默认背景');
  } });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!f) return;
    let data = '';
    try { data = await compressBgImage(f); } catch (_) { uiToast('无法读取这张图片'); return; }
    try { localStorage.setItem(UI_KEYS.bg, data); }
    catch (_) { uiToast('保存失败：存储空间不足，请换一张更小的图片'); return; }
    applyCustomBg(data);
    uiToast('已设置自定义背景');
  });

  const alphaVal = h('span', { class: 'theme-pop-val' });
  const glassVal = h('span', { class: 'theme-pop-val' });
  const otherVal = h('span', { class: 'theme-pop-val' });
  const otherRange = h('input', { type: 'range', min: String(OTHER_ALPHA_MIN), max: '100', step: '5', 'aria-label': '其它透明度' });
  otherRange.addEventListener('input', () => {
    const v = parseInt(otherRange.value, 10);
    otherVal.textContent = v + '%';
    applyOtherAlpha(v);
  });
  otherRange.addEventListener('change', () => {
    const v = parseInt(otherRange.value, 10);
    try { localStorage.setItem(UI_KEYS.other, String(v)); } catch (_) {}
  });
  const range = h('input', { type: 'range', min: String(CARD_ALPHA_MIN), max: '100', step: '5', 'aria-label': '卡片透明度' });
  range.addEventListener('input', () => {
    const v = parseInt(range.value, 10);
    alphaVal.textContent = v + '%';
    applyCardAlpha(v);
  });
  range.addEventListener('change', () => {
    const v = parseInt(range.value, 10);
    try { localStorage.setItem(UI_KEYS.alpha, String(v)); } catch (_) {}
  });

  const glassRange = h('input', { type: 'range', min: String(GLASS_BLUR_MIN), max: String(GLASS_BLUR_MAX), step: '1', 'aria-label': '毛玻璃强度' });
  glassRange.addEventListener('input', () => {
    const v = parseInt(glassRange.value, 10);
    glassVal.textContent = v + 'px';
    applyGlassBlur(v);
  });
  glassRange.addEventListener('change', () => {
    const v = parseInt(glassRange.value, 10);
    try { localStorage.setItem(UI_KEYS.glass, String(v)); } catch (_) {}
  });

  // 右上角圆形关闭：与 Esc / 点击外部 / 短按主题按钮的收起走同一条路径
  const closeBtn = h('button', { type: 'button', class: 'theme-pop-close', 'aria-label': '关闭外观设置', title: '关闭',
    html: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    onclick: () => closeThemePop() });
  const pop = h('div', { class: 'theme-pop', role: 'dialog', 'aria-label': '外观设置', hidden: true },
    h('div', { class: 'theme-pop-head' }, h('div', { class: 'theme-pop-title', text: '外观' }), closeBtn),
    h('div', { class: 'theme-pop-sec' },
      h('div', { class: 'theme-pop-label', text: '自定义背景' }),
      h('div', { class: 'theme-pop-row' }, pickBtn, resetBtn),
      h('div', { class: 'theme-pop-hint', text: '图片只保存在本机，仅用于界面背景。' }),
      fileInput),
    h('div', { class: 'theme-pop-sec' },
      h('div', { class: 'theme-pop-label' }, h('span', { text: '卡片透明度' }), alphaVal),
      range,
      h('div', { class: 'theme-pop-label' }, h('span', { text: '其它透明度' }), otherVal),
      otherRange),
    h('div', { class: 'theme-pop-sec' },
      h('div', { class: 'theme-pop-label' }, h('span', { text: '毛玻璃强度' }), glassVal),
      glassRange));
  document.body.append(pop);
  pop._range = range;
  pop._alphaVal = alphaVal;
  pop._otherRange = otherRange;
  pop._otherVal = otherVal;
  pop._glassRange = glassRange;
  pop._glassVal = glassVal;
  return pop;
}

function openThemePop() {
  if (!themePop) themePop = buildThemePop();
  const v = readCardAlpha();
  themePop._range.value = String(v);
  themePop._alphaVal.textContent = v + '%';
  const o = readOtherAlpha();
  themePop._otherRange.value = String(o);
  themePop._otherVal.textContent = o + '%';
  const g = readGlassBlur();
  themePop._glassRange.value = String(g);
  themePop._glassVal.textContent = g + 'px';
  themePop.classList.remove('is-closing');
  themePop.hidden = false;
  themePop.classList.add('is-opening');
  if (!themePopListening) {
    document.addEventListener('pointerdown', onThemePopDown, true);
    document.addEventListener('keydown', onThemePopKey);
    themePopListening = true;
  }
}
function closeThemePop() {
  if (!themePop || themePop.hidden || themePop.classList.contains('is-closing')) return;
  themePop.classList.remove('is-opening');
  themePop.classList.add('is-closing');
  setTimeout(() => { themePop.hidden = true; themePop.classList.remove('is-closing'); }, 220);
  if (themePopListening) {
    document.removeEventListener('pointerdown', onThemePopDown, true);
    document.removeEventListener('keydown', onThemePopKey);
    themePopListening = false;
  }
}

// 诊断（只记录，不改行为）：底栏 / 主题按钮被按下后，它自己的按下处理器是否真的收到了这次按下。
// 收不到 = 事件被别的层拦走，或者根本没派发到页面；日志里带上此刻坐标的 elementFromPoint，就能看出是谁挡住的。
let probeBarSeen = 0, probeThemeSeen = 0;
tabbarEl.addEventListener('pointerdown', () => { probeBarSeen = Date.now(); }, { passive: true });
themeBtn.addEventListener('pointerdown', () => { probeThemeSeen = Date.now(); }, { passive: true });
document.addEventListener('pointerdown', (e) => {
  const t0 = Date.now();
  const r = (el) => el.getBoundingClientRect();
  const b = r(tabbarEl), th = r(themeBtn);
  const inBar = e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom;
  const inTheme = e.clientX >= th.left && e.clientX <= th.right && e.clientY >= th.top && e.clientY <= th.bottom;
  if (!inBar && !inTheme) return;
  const kind = inBar ? 'bar' : 'theme';
  const x = Math.round(e.clientX), y = Math.round(e.clientY);
  setTimeout(() => {
    if ((kind === 'bar' ? probeBarSeen : probeThemeSeen) >= t0) return;
    const hit = document.elementFromPoint(x, y);
    const desc = (el) => !el ? 'null' : (el.id ? '#' + el.id : el.tagName + '.' + String(el.className.baseVal ?? el.className).split(' ')[0]);
    const mask = document.getElementById('sheetMask');
    uiLog('warn', kind === 'bar' ? '底栏按下未到达按压处理' : '主题按钮按下未到达按压处理', JSON.stringify(uiStateSnap({
      x, y, hit: desc(hit), pointerType: e.pointerType, isPrimary: e.isPrimary,
      maskOpacity: mask ? (mask.style.opacity || '') : '-', maskHidden: mask ? mask.hidden : '-',
      barPointerCaptured: !!(tabbarEl.hasPointerCapture && barDown && tabbarEl.hasPointerCapture(barDown.id)),
      swipeBlocked: swipeBlocked(),
    })));
  }, 60);
}, { capture: true, passive: true });
// 长按判定：按下后 480ms 仍未抬起就视为长按；抬起、移出或取消则作废
themeBtn.addEventListener('pointerdown', () => {
  themeLongFired = false;
  themePressAt = Date.now();
  clearTimeout(themePressTimer);
  themePressTimer = setTimeout(() => {
    themeLongFired = true;
    // 弹窗已开着：再次长按收起（与短按收起一致），不重复打开
    if (themePop && !themePop.hidden) { closeThemePop(); return; }
    openThemePop();
  }, 480);
});
['pointerup', 'pointerleave', 'pointercancel'].forEach(t =>
  themeBtn.addEventListener(t, (ev) => {
    // 按住已超过长按时长却没触发（被取消/移出）：记录，便于定位
    if (themePressAt && !themeLongFired && Date.now() - themePressAt >= 480 && ev.type !== 'pointerleave') {
      uiLog('warn', '主题按钮长按未触发', JSON.stringify(uiStateSnap({ evt: ev.type, pressMs: Date.now() - themePressAt, popOpen: !!(themePop && !themePop.hidden) })));
    }
    themePressAt = 0;
    clearTimeout(themePressTimer);
  }));
themeBtn.addEventListener('contextmenu', (ev) => ev.preventDefault());
