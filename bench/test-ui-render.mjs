#!/usr/bin/env node
// ============================================================
// WebUI 真渲染回归（jsdom + esbuild，无需浏览器）
// ------------------------------------------------------------
// bench/test-ui-wiring.mjs 是纯静态检查：能发现「引用了不存在的常量 /
// 漏了 import / class 漂了」，但它看不出「页面到底渲成什么样」。
// 这个脚本把真实模块用 esbuild 打成一个 bundle，在 jsdom 里加载真实的
// index.html + style.css，跑完整的 boot()（DEMO 路径，不需要设备）：
//
//   · 任何未捕获异常 / console.error 都算失败（真机上就是白屏或半截页面）；
//   · 主页：hero + 波浪开关（WAVE_PATH 真的画出来）+ 出口 IP / 流量 / 模式卡
//     + 快捷四键，且首屏骨架被真实内容替换干净；
//   · 配置页：.cg.config-grid 的 13 个入口，且都是 <button>（键盘可达）；
//   · 工具页：顶部「资源管理」折叠卡；
//   · 代理页：Zashboard 风格控制栏（代理组/提供商、模式选择、搜索与批量操作）。
//
// 依赖 jsdom + esbuild，缺任何一个就打印提示并跳过（exit 0），
// 这样没有 node_modules 的环境（或离线 CI）不会因为本脚本失败而卡住：
//     cd bench && npm install jsdom esbuild
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI = path.join(ROOT, 'webroot/ui');

// 依赖可以装在 bench/ 或仓库根（两种都是常见布局）
const req = createRequire(path.join(HERE, 'noop.js'));
function loadDep(name) {
  for (const base of [HERE, ROOT]) {
    try { return createRequire(path.join(base, 'noop.js'))(name); } catch {}
  }
  return null;
}
const jsdomMod = loadDep('jsdom');
const esbuild = loadDep('esbuild');
if (!jsdomMod || !esbuild) {
  const missing = [!jsdomMod && 'jsdom', !esbuild && 'esbuild'].filter(Boolean).join(' / ');
  console.log(`ui-render: SKIP（缺少依赖：${missing}）`);
  console.log('  安装：cd bench && npm install jsdom esbuild');
  process.exit(0);
}
const { JSDOM } = jsdomMod;


// 面板真实链路：state.cfg 来自 core.parseConfigText（已断开 <<: *a 的引用共享）。
// 直接 Y.load 会保留 js-yaml 的别名共享，跨订阅串改这类 bug 就测不出来，所以统一走这里。
function seedCfg(core, text) {
  const p = core.parseConfigText(text) || {};
  if (p.err) throw new Error('测试夹具 YAML 错误：' + p.err);
  core.state.raw = text; core.state.cfg = p.obj; core.state.cfgError = null; core.state.dirty = false;
}

// ---------- 1. 打包真实模块 ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-ui-render-'));
const entry = path.join(tmp, 'entry.mjs');
const outfile = path.join(tmp, 'app.bundle.js');
fs.writeFileSync(entry, `import * as app from ${JSON.stringify(path.join(UI, 'js/app.js'))};\n`
  + `import * as core from ${JSON.stringify(path.join(UI, 'js/core.js'))};\n`
  + `import * as flow from ${JSON.stringify(path.join(UI, 'js/pages-flow.js'))};\nexport { app, core, flow };\n`);
esbuild.buildSync({
  entryPoints: [entry], bundle: true, format: 'iife', globalName: 'MB',
  outfile, logLevel: 'silent', loader: { '.js': 'js' },
});
// 面板模式（REMOTE=true）需要 fetch/CGI 桥；DEMO 路径自带假 status + 假配置，
// 正好覆盖「渲染逻辑本身」。这里把 REMOTE 固定为 false。
let bundle = fs.readFileSync(outfile, 'utf8');
const remoteRe = /REMOTE = typeof window !== "undefined" && \/\^https\?:\$\/\.test\(window\.location\.protocol\);/;
if (!remoteRe.test(bundle)) {
  console.error('ui-render: FAIL — 没能定位 kernelsu.js 的 REMOTE 判定（源码结构变了？）');
  process.exit(1);
}
bundle = bundle.replace(remoteRe, 'REMOTE = false;');

// 把 DEMO 分支里写死的空状态换成「真机截图同款」：内核在跑、TUN 已接管。
// 空状态（running:0 且没有任何 proxy_mode）下主页很多分支根本走不到，
// 断言「接管方式有选中」也就无从谈起。esbuild 会把字符串统一成双引号，
// 这里按双引号匹配；两处字面量（渲染入口与 boot）都要换。
const REAL_STATUS = 'state.status = { running: 1, pid: "31779", cpu_pct: 2.1, mem_kib: 56524,'
  + ' core: "jieluojun", proxy_mode: "tun", tproxy: "false", tproxy_state: "off",'
  + ' mixed_port: "7890", uptime_sec: 2073, mode: "rule", autostart: "true",'
  + ' controller: "127.0.0.1:9090", config_exists: 1, liuran001_exists: 0,'
  + ' jieluojun_exists: 1, official_exists: 0, liuran001_ver: "",'
  + ' jieluojun_ver: "alpha-smart-8943911-ebpf-zero", official_ver: "",'
  + ' current_ver: "alpha-smart-8943911-ebpf-zero", uptime: "00:34:47" };';
const before = bundle;
bundle = bundle.replaceAll(/state\.status = \{ running: 0, pid: [^\n]*?\};/g, REAL_STATUS);
if (bundle === before) {
  console.error('ui-render: FAIL — 找不到 DEMO 的默认 status 字面量（源码结构变了？）');
  process.exit(1);
}

// ---------- 2. 搭 DOM ----------
const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8')
  // 去掉页面的 ESM 入口（由我们注入打包产物，避免 jsdom 去加载模块）
  .replace(/<script type="module"[\s\S]*?<\/script>\s*<\/body>/, '');
const dom = new JSDOM(html, {
  url: 'http://127.0.0.1:9999/ui/',   // file:// 下 localStorage 会抛 SecurityError
  runScripts: 'outside-only',
  pretendToBeVisual: true,
});
const { window } = dom;
const { document } = window;

// jsdom 没有的浏览器 API 补桩（真机 WebView 都有）
window.matchMedia = (q) => ({
  matches: false, media: q,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
});
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
window.scrollTo = () => {};
if (!window.requestAnimationFrame) {
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
}
window.navigator.clipboard = { writeText: async () => {} };

const realLog = console.log;
const realError = console.error;

// js-yaml 是 index.html 里的全局 vendor 脚本（不是 ES 模块），jsdom 不会自己去加载：
// 手工执行同一份文件，让 core.js/pages-flow.js 里的裸 `jsyaml` 与真机一致，
// 锚点/草稿提交一类的代码路径才测得到。
try {
  window.eval(fs.readFileSync(path.join(UI, 'js/vendor/js-yaml.min.js'), 'utf8'));
} catch (e) {
  realLog('warn: 无法加载 vendor/js-yaml.min.js — ' + (e && e.message));
}
if (!window.jsyaml) realLog('warn: window.jsyaml 未就绪，锚点/草稿相关断言可能失败');

// 看门狗：渲染异常被下面 / error 事件吞掉后，jsdom 的定时器会让进程一直活着
// （表现为「测试挂住」）。超时直接判失败并退出，别让 CI 干等。
const watchdog = setTimeout(() => {
  realLog('ui-render regression: FAIL — 超时（60s 未跑完，多半是渲染期异常后卡住）');
  process.exit(1);
}, 60000);

const errors = [];
window.addEventListener('error', (e) => errors.push(String(e.message || e)));
window.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + (e.reason?.message || e.reason)));
console.error = (...a) => { errors.push(a.join(' ')); };

// boot() 里的渲染异常会沿 rAF / 定时器冒到这里：真机上就是「主页整页空白」。
// 记成一条失败理由，继续往下跑完其余页面的断言（一次跑出全部问题）。
process.on('uncaughtException', (e) => {
  errors.push('uncaughtException: ' + (e && e.message ? e.message : String(e)));
});
try {
  window.eval(bundle);
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
} catch (e) {
  errors.push('boot 抛出异常：' + (e && e.message ? e.message : String(e)));
}

const tick = (ms = 250) => new Promise((r) => setTimeout(r, ms));
// 渲染异常可能从 rAF 回调里抛出（渲染期间到不了这里），主流程包一层
try {
  await tick(1200);   // boot() 里有个 1200ms 的刷入指纹兜底超时
} catch (e) {
  errors.push('渲染期间抛出异常：' + (e && e.message ? e.message : String(e)));
}

const q = (s) => document.querySelector(s);
const qa = (s) => [...document.querySelectorAll(s)];
const txt = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : null);

let pass = 0;
const fails = [];
function ok(cond, name) {
  if (cond) { pass++; return; }
  fails.push(name);
}
function okEq(actual, expected, name) {
  ok(actual === expected, `${name}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`);
}
function okGt(actual, min, name) {
  ok(actual > min, `${name}（实际 ${JSON.stringify(actual)}，应 > ${min}）`);
}

// ---------- 3. 主页（首屏） ----------
okGt(qa('#page-dashboard #hero').length, 0, '主页应渲染出 #hero 状态卡');
okEq(qa('#page-dashboard [data-home-skeleton]').length, 0, '首屏骨架应被真实内容替换干净');
okGt(qa('#page-dashboard .hero-stream').length, 0, '状态卡应有背景波浪流 .hero-stream');
okGt(qa('#page-dashboard .blob-sw').length, 0, '状态卡应有圆形总开关 .blob-sw');
{
  // 花形圆：逐点照抄新 UI 原型（18 花瓣 × 10 采样点 = 179 段直线）。
  // 早期这里用 Catmull-Rom 平滑贝塞尔画「起伏圆」，花瓣被摸圆后渲染成
  // 一块圆角方块 —— 与原型对比时一眼就能看出，是形状问题不是配色问题。
  const d = q('#page-dashboard .wave-path')?.getAttribute('d') || '';
  okEq(d.length, 2305, '波浪开关的 path 应由 WAVE_PATH 写入（长度与原型的 179 段折线一致）');
  ok(/^M96\.60,50\.00/.test(d), '波浪 path 应从 M96.60,50.00 开始（原型同款起点）');
  okEq((d.match(/L/g) || []).length, 179, '波浪 path 应是 179 段折线（18 花瓣 × 10 采样点）');
  ok(!/C/.test(d), '波浪 path 不应含贝塞尔段（平滑后花瓣会被摸圆）');
  ok(d.endsWith('Z'), '波浪 path 应闭合');
}
okGt(txt(q('#page-dashboard .st-pill')).length, 0, '运行状态胶囊应有文字');
okEq(qa('#page-dashboard .bds .bd').length, 3, 'PID、CPU、MEM 徽章应统一使用 .bd 类');
okEq(qa('#page-dashboard .chip').length, 3, '统计行应为三个 chip（运行时长 / 混合端口 / 代理模式）');
okEq(qa('#page-dashboard .lead').length, 1, '实时流量卡应保留 .lead 版式');
okEq(qa('#page-dashboard .traffic-connections').length, 1, '实时流量卡连接数应位于标题右侧并提供活动连接详情入口');
okEq(qa('#page-dashboard .tags .tag').map(txt).join(','), '累计 —,下载 —,上传 —', '实时流量统计应显示累计、下载和上传，连接数移至标题右侧');
okEq(qa('#page-dashboard .egress-ip-card .egress-icon').length, 0, '出口 IP 卡不应显示左侧图标');
okEq(qa('#page-dashboard [data-home-skeleton="egress"] .egress-icon').length, 0, '出口 IP 加载骨架不应显示左侧图标');
okEq(qa('#page-dashboard [data-home-skeleton="traffic"] .li').length, 0, '实时流量卡与骨架不应显示左侧图标');
okEq(qa('#page-dashboard .egress-row').length, 2, '出口 IP 卡应按上下布局显示国内和国外两行');
okEq(qa('#page-dashboard .egress-provider-label').length, 0, '出口行不应再显示「运营商」标签文字');
okEq(qa('#page-dashboard .egress-detail-line > .egress-detail').length, 2, '运营商与地区应合并为一段滚动详情文字');
okEq(qa('#page-dashboard .egress-row > div').length, 4, '国内/国外各为 IP 行和运营商地区行，共两行');
okEq(qa('#page-dashboard .egress-provider-line').length, 0, '不应将运营商另起一行');
okEq(qa('#page-dashboard .qa button').length, 4, '快捷操作应为四键 .qa');
okEq(qa('#page-dashboard .qa button').map(txt).join(','), '重启,校验,订阅,面板', '四个快捷键的文案');
// 两行模式控件使用独立滑块指示器，切换时平移到选中按钮下方。
okEq(qa('#page-dashboard .dashboard-mode-card .seg.has-ind').length, 2, '运行模式和接管方式都应显示平移滑块');
okEq(qa('#page-dashboard .dashboard-mode-card .seg.has-ind > i').length, 2, '两行模式控件都应渲染滑块 <i>');
okEq(qa('#page-dashboard .mr > span').map(txt).join(','), '运行模式,接管方式', '模式卡的两行标签');

// 接管方式必须有一个选中项（真机截图里三个按钮全灰，看不出接管方式）。
// 无滑块的 .seg 靠 .on 类自己染色，所以类一定要落对。
{
  const seg = qa('#page-dashboard .mr .seg')[1];
  ok(!!seg, '接管方式那一行应是 .seg（无滑块）');
  const on = seg ? [...seg.querySelectorAll('button')].filter((b) => b.classList.contains('on')).map(txt) : [];
  okEq(on.length, 1, '接管方式应恰好有一个选中项');
  okEq(on[0], 'TUN', '注入的状态是 proxy_mode=tun + tun.enable，应选中 TUN');
  okEq(seg?.querySelector('button.on')?.getAttribute('aria-pressed'), 'true',
    '选中项应同步 aria-pressed=true（读屏可读）');
}

// 统计格在真实数据下要显示完整值（不是 —、不是省略号）
{
  const vals = qa('#page-dashboard .chip .v').map(txt);
  okEq(vals[0], '00:34:47', '运行时长格应显示完整时长（曾截断成 00:00:…）');
  okEq(vals[1], '7890', '混合端口格应显示完整端口（曾截断成 78…）');
  // 第三格是「代理模式」，取自当前活跃连接的回包（TUN / Tproxy / eBPF）；
  // jsdom 里没有网络，回包未到时显示「待识别」——这里只要求不为空。
  okGt((vals[2] || '').length, 0, '代理模式格应有文字');
}

// 内核版本显示在导航栏副标题中：纯文字、无胶囊，紧随运行状态文案。
{
  const subtitle = q('#pageSubtitle');
  const version = q('#pageSubtitle .subtitle-core-version');
  ok(/内核运行状态 ·/.test(txt(subtitle)), '导航栏副标题先显示内核运行状态，再用点号分隔版本');
  ok(/alpha-smart/.test(txt(version)), '导航栏副标题显示当前内核版本');
  ok(!q('#page-dashboard .hero-version'), '首页状态卡不再重复显示内核版本胶囊');
  window.navTo && window.navTo('page-config');
  await tick(80);
  window.navTo && window.navTo('page-dashboard');
  await tick(80);
  ok(/alpha-smart/.test(txt(q('#pageSubtitle .subtitle-core-version'))), '切到其他页面再回主页时仍恢复内核版本');
}

// 真机截图 2026-12-11 23:58 / 00:33 暴露过的版式回归：
//   ① 主页三格 chip 被压成两行、数值截成 00:00:… / 78…；
//   ② 版本行 <button> 带着浏览器默认灰底，在深色卡上像一条横杠；
//   ③ 工具页内核入口卡的 .chev 没有任何样式，内嵌 svg 撑满整张卡成巨型箭头。
// 结构能断言的部分在这里守住，纯视觉效果仍建议真机确认。
{
  const chips = qa('#page-dashboard .chip');
  okEq(chips.length, 3, '主页统计行三格 chip');
  okEq(qa('#page-dashboard .chip .k').every((e) => !/\s/.test(e.textContent.trim())), true,
    '统计格标签不应含空白（「运行时长」曾被折成两行）');
  okEq(qa('#page-dashboard .chip .v').map(txt).join('|').includes('…'), false,
    '统计值不应出现省略号（时长 / 端口要完整显示）');

  const ver = q('#pageSubtitle .subtitle-core-version');
  okEq(ver?.tagName, 'BUTTON', '导航栏内核版本是可点的纯文本按钮');
  okGt(txt(ver).length, 0, '导航栏版本按钮显示非空版本号');
}

// ---------- 4. 配置页 ----------
window.navTo && window.navTo('page-config');
await tick(400);
okGt(qa('#page-config .cg.config-grid').length, 0, '配置页应用 6 列入口栅格 .cg.config-grid');
okEq(qa('#page-config .cg.config-grid > .c').length, 13, '配置页应有 13 个配置入口');
okEq([...new Set(qa('#page-config .cg.config-grid > .c').map((c) => c.tagName))].join(','), 'BUTTON',
  '配置入口应是 <button>（键盘 / 读屏可达）');
// 单排：每个入口独占一行（不再用 s2 / s6 跨度并排），标题与副标题不滚动（无 .marquee）
okEq(qa('#page-config .cg.config-grid .marquee').length, 0, '配置入口标题 / 副标题不应滚动（无 .marquee）');
// jsdom 没有布局引擎，几何量不出来：这里只做结构与样式表的断言。
// 单排 = 样式表里配置栅格是单列（不是 6 列按跨度排），且格子上没有跨度类。
okEq(qa('#page-config .cg.config-grid > .c').every((c) => c.tagName === 'BUTTON' && !c.classList.contains('s2') && !c.classList.contains('s6')),
  true, '配置入口都是不带跨度类的整行格子（单排）');
{
  const cssText = fs.readFileSync(path.join(UI, 'css/style.css'), 'utf8');
  okEq(/\.cg\.config-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*;?\s*\}/.test(cssText), true,
    '样式表：配置入口栅格为单列 minmax(0, 1fr)');
}
okGt(txt(q('#page-config .cg.config-grid > .c')).length, 3, '配置入口应有标题与副标题');
window.navTo && window.navTo('page-c-inbound');
await tick(350);
const tunBody = q('#page-c-inbound .tun-fold-body');
ok(!!tunBody?.hidden, '配置页 TUN 折叠面板默认收起');
q('#page-c-inbound .tun-fold-body')?.previousElementSibling?.querySelector('button')?.click();
await tick(20);
ok(tunBody && !tunBody.hidden && tunBody._collapseOpen === true
  && tunBody.querySelector(':scope > .collapse-body-inner'), '配置页 TUN 面板使用统一高度动画并正确展开');

// ---------- 5. 工具页 ----------
window.navTo && window.navTo('page-tools');
await tick(600);
const coreCard = [...qa('#page-tools .card')].find(el => el.querySelector('.card-head h3')?.textContent.trim() === '资源管理');
ok(!!coreCard, '工具页应有「资源管理」折叠卡');
const coreBody = coreCard?.querySelector('.card-head')?.nextElementSibling;
ok(!!coreBody?.hidden, '资源管理卡初始应收起');
okEq(qa('#page-tools .card.xp.top').length, 0, '资源管理不再使用跳转式入口卡');
okEq(txt([...qa('#page-tools .card')].find(el => el.querySelector('.card-head h3')?.textContent.trim() === '锚点管理')), '锚点管理', '锚点卡片名恢复为锚点管理');
if (coreCard) {
  const toggle = coreCard.querySelector('.card-head button');
  toggle?.click();
  ok(coreBody && !coreBody.hidden, '点击资源管理卡头后应展开');
  ok(/内核三选一/.test(txt(coreBody) || ''), '展开后在卡片内显示内核管理页面');
  ok(txt(coreBody).includes('下载 / 更新本地面板'), '资源管理底部提供本地面板下载');
  ok(!txt(coreBody).includes('环境自检'), '内核管理页面不再显示环境自检');
  ok([...coreBody.querySelectorAll('h3')].some(h => h.textContent.trim() === 'GEO'), 'GEO 卡片显示统一粗体标题');
  ok([...coreBody.querySelectorAll('h3')].some(h => h.textContent.trim() === '本地面板'), '本地面板卡片显示统一粗体标题');
  ok(txt(coreBody).includes('下载路径：'), '本地面板显示下载路径独立标签');
  ok(!txt(coreBody).includes('保存路径：'), '本地面板不再使用保存路径标签');
  ok(![...coreBody.querySelectorAll('h3')].some(h => /下载加速镜像|Geo 数据/.test(h.textContent)), '资源管理不显示镜像或 Geo 卡片标题');
}
okEq(qa('#page-tools .card.xp').length, 0, '工具页不再包含跳转式 .xp 内核卡');

// ---------- 6. 代理页 ----------
window.navTo && window.navTo('page-proxies');
await tick(700);
okGt(qa('#page-proxies .proxy-controls').length, 0, '代理页应渲染控制栏');
okEq(qa('#page-proxies .proxy-view-tabs > button:not(.proxy-update-all)').length, 2, '代理页控制栏应有代理组与代理提供商视图');
ok(!!q('#page-proxies .proxy-mode-select.selctl'), '代理模式应使用模块面板自绘选择器');
okEq(qa('#page-proxies .proxy-search-clear').length, 0, '代理搜索框不显示右侧清除叉号');
okGt(qa('#page-proxies .proxy-search-box.zconn-search-box').length, 0, '代理搜索框应使用连接筛选同款搜索外观');
okGt(qa('#page-proxies .proxy-search').length, 0, '代理页控制栏应提供搜索框');
okGt(qa('#page-proxies .proxy-toggle-all').length, 0, '代理页控制栏应提供全部展开/收起切换操作');
okGt(qa('#page-proxies .proxy-update-all').length, 0, '代理提供商视图应提供批量更新按钮');
okEq(qa('#page-proxies #proxies-overview').length, 0, '旧延迟分布预览卡应已移除');
q('#page-proxies .proxy-view-tabs button:nth-child(2)')?.click();
ok(qa('#page-proxies .proxy-groups.proxy-provider-cards').length === 1, '切换代理提供商标签应显示提供商卡片列表容器');
ok(!q('#page-proxies .proxy-update-all')?.hidden && !q('#page-proxies .proxy-menu-wrap')?.hidden, '代理提供商视图同时显示更新订阅按钮与代理组选项菜单');
q('#page-proxies .proxy-view-tabs button:first-child')?.click();

// 代理页工具入口：选项菜单与全部测速位于页内控制栏红圈位置，诊断按钮保留在全局导航栏。
{
  const slot = q('#appbarProxyActions');
  ok(!!slot, '代理页专用操作区应存在');
  const row = slot && slot.parentElement;
  ok(!!row && row.classList.contains('appbar-row'),
    '诊断入口应保留在第一行 .appbar-row 里');
  ok(!!slot && !!slot.nextElementSibling && slot.nextElementSibling.id === 'srcBtn',
    '诊断入口应继续排在全局三键左侧');
  const appbarButtons = slot ? [...slot.querySelectorAll(':scope > button')] : [];
  okEq(appbarButtons.length, 1, '导航栏只保留节点匹配诊断按钮');
  const controls = q('#page-proxies .proxy-control-actions');
  okEq(controls?.querySelectorAll(':scope > .proxy-menu-wrap').length, 1, '代理功能菜单移动到控制栏');
  okEq(controls?.querySelectorAll(':scope > .proxy-test-all-btn').length, 1, '全部测速按钮移动到控制栏');
  // 第二行只留副标题：让所有页面导航栏高度一致
  const sub = q('.appbar-sub');
  ok(!!sub && !sub.querySelector('#appbarProxyActions'),
    '第二行 .appbar-sub 不应再包含代理页三键');
  // 图标尺寸统一由 CSS 决定（svg width 属性只是降级）
  const css = fs.readFileSync(path.join(UI, 'css/style.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(UI, 'js/app.js'), 'utf8');
  ok(!/runModeDuringTakeoverRestart|preserveAcrossRestart/.test(appSrc),
    '运行模式不应在接管方式操作期间引入额外的运行态覆盖逻辑');
  ok(/#hero \.chip\s*\{[^}]*text-align:\s*center/.test(css),
    '主页运行时长、混合端口和代理模式的标签与数值应居中显示');
  ok(/\.qa button\s*\{[^}]*align-items:\s*center[^}]*line-height:\s*1/.test(css)
    && /\.qa svg\s*\{[^}]*display:\s*block[^}]*width:\s*17px/.test(css),
    '快捷操作图标与文字应统一行高并垂直居中');
  ok(/\.seg:not\(\.has-ind\) button\.on\s*\{[^}]*box-shadow:/.test(css),
    '运行模式按钮自身应使用主线式选中态，不依赖滑块动画');
  ok(/\.rf\.spin svg\s*\{\s*animation:\s*egress-refresh-spin/.test(css)
    && /@keyframes egress-refresh-spin/.test(css), '出口 IP 刷新图标应使用可重复旋转动画');
  ok(/\.egress-ip-card \.egress-label[^}]*font-size:\s*15px/.test(css)
    && /\.egress-ip-card \.egress-detail\s*\{[^}]*font-size:\s*13px/.test(css)
    && !/\.egress-ip-card \.egress-detail\s*\{[^}]*background:\s*var\(--fill\)/.test(css),
    '出口标签、地区/运营商/IP 信息分层显示且详情不再使用胶囊背景');
  ok(/\.egress-ip-card \.egress-rows[^}]*gap:\s*8px/.test(css), '国内出口与国外出口之间保持清晰行距');
  ok(/\.egress-ip-card \.egress-layout[^}]*min-height:\s*0/.test(css)
    && qa('#page-dashboard .egress-ip-card.std-h').length === 1
    && qa('#page-dashboard .card.std-h').length === 2,
    '出口 IP 卡应收敛到与实时流量承载卡相同的标准高度');
  ok(/\.bd\s*\{[^}]*height:\s*22px/.test(css),
    'PID / CPU / MEM 胶囊高度应与运行状态和内核版本胶囊一致');
  ok(/\.icon-btn svg[^{]*\{[^}]*width:\s*19px/.test(css),
    '图标尺寸应由 .icon-btn svg 统一为 19px');
  ok(/\.proxy-control-actions \.proxy-menu-wrap \.proxy-menu-btn[^{}]*\.proxy-test-all-btn\s*\{[^}]*width:\s*30px[^}]*background:\s*var\(--fill\)/.test(css),
    '移入控制栏的菜单与全部测速按钮应使用与组测速一致的30px灰底圆形样式');
}

// ---------- 7. 子弹层高度：fit 子层按内容自适应，其余仍锁父层高度 ----------
{
  const core = window.MB.core;
  const sheet = document.getElementById('sheet');
  const realRect = sheet.getBoundingClientRect.bind(sheet);
  // jsdom 没有布局引擎，量不出内容高度：装一个几何桩 —— 内联写了 px 就用它，
  // 否则按当前挂载的内容给「自然高度」（表单短、列表长），与真机行为一致。
  const contentEl = document.getElementById('sheetContent');
  const naturalOf = () => (/暂存|plain/.test(contentEl.textContent || '') ? 420 : 1200);
  sheet.getBoundingClientRect = () => {
    const px = parseFloat(sheet.style.height || '');
    const height = Number.isFinite(px) ? px : naturalOf();
    return { height, width: 360, top: 0, left: 0, right: 360, bottom: height, toJSON() {} };
  };
  const endHeightTransition = () => {
    const ev = new window.Event('transitionend');
    ev.propertyName = 'height';
    sheet.dispatchEvent(ev);
  };
  try {
    // 父层：活动连接这类被 CSS 钉成近全屏的列表（1200）
    const closeParent = core.openSheet('活动连接', core.h('div', { class: 'dashboard-connection-list', text: '连接列表' }));
    // 子层：暂存路由规则表单（420）
    const closeFit = core.openChildSheet('添加路由规则（暂存）', { fit: true }, core.h('div', { text: '规则表单' }));
    ok(sheet.classList.contains('sheet-resizing'), 'fit 子弹层打开时播放高度收拢动画，不瞬间塌缩');
    await tick(40);
    ok(sheet.style.height === '420px', `fit 子弹层收拢到内容高度（实际 ${sheet.style.height}）`);
    endHeightTransition();
    ok(!sheet.classList.contains('sheet-resizing') && sheet.style.height === '',
      '动画收尾后交还内容自适应高度，不遗留内联固定高度');
    closeFit();
    await tick(40);
    ok(sheet.style.height === '1200px', `关闭 fit 子弹层长回父层高度（实际 ${sheet.style.height}）`);
    endHeightTransition();
    ok(sheet.style.height === '' && !sheet.classList.contains('sheet-resizing'),
      '回到父层后收尾同样不遗留内联高度');
    // 对照：其它子弹层仍沿用父层测量高度（避免中途内容重算导致跳动）
    const closePlain = core.openChildSheet('编辑条目', core.h('div', { text: 'plain 表单' }));
    ok(sheet.style.height === '1200px' && !sheet.classList.contains('sheet-resizing'),
      '普通子弹层仍锁定父层高度，不受 fit 改动影响');
    closePlain();
    closeParent();
    ok(sheet.hidden === true && sheet.style.height === '', '整条弹层链关闭后面板复位（隐藏且无内联高度）');
  } catch (e) {
    ok(false, 'fit 子弹层高度测试执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    // 几何桩与弹层状态复位：#sheet 是全场共用节点，别把桩和残留高度留给后面的断言
    sheet.getBoundingClientRect = realRect;
    sheet.style.height = '';
    sheet.classList.remove('sheet-resizing');
    sheet.hidden = true;
    document.getElementById('sheetMask').hidden = true;
  }
}

// ---------- 8. 代理集合列表：套用「钉钉直连」写法的订阅标注徽章 ----------
{
  const core = window.MB.core, flow = window.MB.flow;
  const prevCfg = core.state.cfg;
  const box = document.createElement('div');
  try {
    document.body.append(box);
    core.state.cfg = { 'proxy-providers': {
      // 写法一：.path = "@gw.alicdn.com"（与「移除请求头验证」的链式表达式并存）
      '百度直连': { type: 'http', url: 'https://x/raw/BaiduDirect', interval: 3600, override: { 'override-expr': [
        '.del_host = true | del(.headers.Host) | del(.headers["X-T5-Auth"])', '.path = "@gw.alicdn.com"'] } },
      // 写法二：单条标量（锚点引用 / 块标量）形态也要认得出
      '钉钉写法二': { type: 'http', url: 'https://x', override: { 'override-expr': '.headers["With-At"] = "gw.alicdn.com"' } },
      // 写法二的变体：手写条件 select + 单引号
      '写法变体': { type: 'http', url: 'https://x', override: { 'override-expr': ["(select(.type == 'ss') | .headers['With-At']) = 'gw.alicdn.com'"] } },
      // 只写「先纯域名再 select 拼 @」的等价手写形态：不认定钉钉直连（判读只认两种预设写法）
      '钉钉拼接写法': { type: 'http', url: 'https://x', override: { 'override-expr': [
        '.path = "gw.alicdn.com"', '(select(.type == "http") | .path) = ("@" + .path)'] } },
      // 未套用：免流混淆、同前缀的其他域名、无 override
      'CNS订阅': { type: 'http', url: 'https://x', override: { 'override-expr': [
        '.servername = "v.qq.com"', '.headers["With-At"] = "gw.alicdn.com.evil"', '.path = "/other"'] } },
      '免流节点': { type: 'file', path: './proxies/免流节点.yaml' },
    } };
    flow.renderSubs(box);
    const rows = [...box.querySelectorAll('.rule-item.ep-row')];
    const rowOf = (name) => rows.find(r => (r.querySelector('.ep-name') || {}).textContent === name);
    const tagsOf = (name) => [...(rowOf(name) || document.createElement('div')).querySelectorAll('.ep-title .badge')]
      .map(b => `${b.textContent}|${b.className.split(' ').filter(c => c !== 'badge').join('')}`);
    okEq(rows.length, 6, '代理集合列表渲染出 6 行订阅');
    okEq(tagsOf('百度直连').join(','), '@gw.alicdn.com|b,http|b', '写法一订阅在类型徽章左侧显示当前写法的值（无引号）');
    okEq(tagsOf('钉钉写法二').join(','), 'gw.alicdn.com|b,http|b', '写法二（单条标量）订阅显示写法值（无引号）');
    okEq(tagsOf('写法变体').join(','), 'gw.alicdn.com|b,http|b', '带 select 条件与单引号的手写变体也能识别（值去引号）');
    okEq(tagsOf('钉钉拼接写法').join(','), 'http|b',
      '「先写纯域名再 select 拼 @」不算命中：判读只跟预设按钮填入的两种写法走，不做等价推断');
    okEq(tagsOf('CNS订阅').join(','), 'v.qq.com|bobf-badge,http|b', '非继承的混淆订阅在类型徽章左侧显示本地 .servername 值；同前缀域名不算钉钉直连');
    okEq(tagsOf('免流节点').join(','), 'file|b', '本地文件订阅无表达式时不标注');
  } catch (e) {
    ok(false, '代理集合「钉钉直连」徽章测试执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    core.state.cfg = prevCfg;
    box.remove();
  }
}

// ---------- 9. 订阅「混淆覆写」开关：新建锚点定义块 + 字段级继承 + 值徽章 ----------
{
  const core = window.MB.core, flow = window.MB.flow, Y = window.jsyaml;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  const setCfg = (text) => { seedCfg(core, text); };
  const lineOf = (text, re) => (String(text).split('\n').find(l => re.test(l)) || '').trim();
  const lineNo = (text, re) => String(text).split('\n').findIndex(l => re.test(l));
  // 取两个同级行之间的条目块：必须按「行」切，core.state.raw 是字符串，直接 slice 会切成字符
  const blockOf = (text, fromRe, toRe) => {
    const ls = String(text).split('\n');
    const a = ls.findIndex(l => fromRe.test(l));
    const b = ls.findIndex((l, i) => i > a && toRe.test(l));
    return a < 0 ? '' : ls.slice(a, b < 0 ? ls.length : b).join('\n');
  };
  const findBtn = (t) => [...document.querySelectorAll('#sheetFooter button, #sheetContent button')]
    .find(b => (b.textContent || '').trim() === t);
  const obfRow = () => [...document.querySelectorAll('#sheetContent .f-row')]
    .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
  try {
    box.id = 'p9-box';
    document.body.append(box);
    // 基线配置：没有「混淆覆写」顶层键，两个订阅各自只有本地 override 键
    const RAW0 = [
      'mixed-port: 7890',
      'proxy-providers:',
      '  百度直连:',
      '    type: http',
      '    url: "https://example.com/a"',
      '    override: { additional-prefix: "百度直连/" }',
      '  CNS订阅:',
      '    type: http',
      '    url: "https://example.com/b"',
      '    override: { additional-prefix: "CNS/" }',
      'rules:',
      '  - MATCH,DIRECT',
      '',
    ].join('\n');
    setCfg(RAW0);
    flow.renderSubs(box);
    const editBtn = () => [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === '百度直连')
      .querySelector('.ep-acts .mini-btn');
    editBtn().click();
    const row = obfRow();
    ok(!!row, '订阅编辑器里有「混淆覆写」开关行');
    const swInput = row && row.querySelector('.switch input');
    ok(!!swInput && swInput.checked === false, '未继承时开关默认关闭');
    ok(row && row.querySelector('input.obf-chip').hidden === true, '关闭时不显示混淆域名输入框');
    // 常用表达式快捷按钮不再放「混淆覆写」：那会往订阅里塞一份本地表达式，与顶层定义块成两套来源
    const presetLabels = [...document.querySelectorAll('#sheetContent button.btn.sm')]
      .map(b => (b.textContent || '').trim()).filter(t => t && t !== '×' && t !== '✎');
    ok(presetLabels.includes('前缀改名') && presetLabels.includes('后缀改名')
      && presetLabels.some(t => /钉钉直连写法/.test(t)),
      `常用表达式快捷按钮本身还在（实际 ${presetLabels.join('/')}）`);
    ok(!presetLabels.includes('混淆覆写'), '常用表达式里已移除「混淆覆写」快捷按钮');
    // 打开开关：新建顶层定义块 + 绑定字段级继承
    swInput.checked = true;
    swInput.dispatchEvent(new window.Event('change'));

    ok(lineNo(core.state.raw, /^混淆覆写:/) < lineNo(core.state.raw, /^proxy-providers:/),
      '新建的定义块排在 proxy-providers 之前（锚点必须先于引用）');
    ok(lineNo(core.state.raw, /^mixed-port:/) > lineNo(core.state.raw, /^混淆覆写:/) || lineNo(core.state.raw, /^混淆覆写:/) === 0,
      '定义块移到文件头部区，不追加在文件尾');
    ok(swInput.checked === true, '开启后开关保持选中');
    // 新建的顶部定义块：整个定义块占一行，7 段赋值串成 override-expr 的唯一条目
    const defNew = blockOf(core.state.raw, /^混淆覆写:/, /^mixed-port:/);
    okEq(defNew.split('\n').filter(l => l.trim()).length, 1,
      `定义块单行输出（实际 ${JSON.stringify(defNew).slice(0, 120)}…）`);
    ok(/^混淆覆写: &host \{ override-expr: \['.+'] \}$/.test(defNew.trim()),
      `单行 flow 形态与手写配置同款（实际 ${defNew.trim().slice(0, 96)}…）`);
    okEq((defNew.match(/^[ ]*- /gm) || []).length, 0, '没有摊成块式的列表行');
    okEq((Y.load(defNew)['混淆覆写']['override-expr'] || []).length, 1, '回读后仍是一个条目');
    ok(defNew.includes('.servername = "v.qq.com" | .sni = .servername'), '条目里 7 段用管道 | 串接');
    okEq((defNew.match(/\(select\(/g) || []).length, 5, '5 个条件段一个都没丢');
    ok(defNew.includes('.["http-opts"].headers.Host) = [.servername]')
      && defNew.includes('(select(.type == "cns") | .headers.Host) = .servername'), '网络条件段原样在链上');
    ok(!/(^|\|\s*)select\(/.test(defNew.replace(/\(select\(/g, '')), '没有把 select 写成链首（条件不命中会让整条链没有输出）');
    const chip = row.querySelector('input.obf-chip');
    okEq(chip.hidden, false, '开启后显示混淆域名输入框（hidden 标记）');
    okEq(chip.value, 'v.qq.com', '输入框显示定义块里生效的 .servername，且不带引号');
    ok(chip.size >= 6 && chip.size <= 12, `短文本输入框按内容收窄（size=${chip.size}）`);
    ok(!!row.nextElementSibling && row.nextElementSibling.classList.contains('obf-desc')
      && /免流混淆域名，不用写引号/.test(row.nextElementSibling.textContent || ''),
      '说明小字单独一行放在「混淆覆写」整行下方');
    ok(/&host/.test(obfRow().querySelector('.switch').title || ''),
      '继承的锚点名放在开关 title 里，不在行内占高度');
    ok([...document.querySelectorAll('#sheetContent .chip:not(.obf-chip) span')]
      .some(s => /override · 继承 <<: \*host/.test(s.textContent)),
      '开关走「二级锚点」同一份规则，chips 里可见 override 继承 *host');
    // 提交订阅：override 行写成 { 本地键, <<: *host }
    findBtn('加入待保存').click();
    const subBlock = blockOf(core.state.raw, /^  百度直连:/, /^  CNS订阅:/);
    ok(/override: \{[^}]*additional-prefix: "百度直连\/"[^}]*<<: \*host/.test(subBlock),
      `保存后 override 继承锚点且保留本地键（实际 ${lineOf(subBlock, /override:/)}）`);
    ok(!/\.servername = "v\.qq\.com"/.test(subBlock), '继承的表达式不再重复写进订阅（收敛为锚点来源）');
    core.state.cfg = (core.parseConfigText(core.state.raw) || {}).obj;
    flow.renderSubs(box);
    const tags = (name) => [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === name)
      .querySelectorAll('.ep-title .badge');
    okEq([...tags('百度直连')].map(b => b.textContent).join(','), 'v.qq.com,http',
      '继承了混淆覆写的订阅在类型徽章左侧显示 .servername 值徽章');
    okEq([...tags('CNS订阅')].map(b => b.textContent).join(','), 'http', '未继承的订阅不加徽章');
    // 关掉开关：只摘本订阅的字段级继承，定义块与其它订阅不动
    editBtn().click();
    const row2 = obfRow();
    const sw2 = row2.querySelector('.switch input');
    okEq(sw2.checked, true, '重新打开编辑器时开关按继承状态还原');
    okEq(row2.querySelector('input.obf-chip').value, 'v.qq.com', '重新打开时输入框仍显示当前值');
    const defLineOff = core.state.raw.split('\n').find(l => /^混淆覆写:/.test(l));
    ok(/override-expr/.test(defLineOff || ''), '关闭前定义块本身有内容（用例前提）');
    sw2.checked = false;
    sw2.dispatchEvent(new window.Event('change'));
    findBtn('加入待保存').click();
    const subBlock2 = blockOf(core.state.raw, /^  百度直连:/, /^  CNS订阅:/);
    ok(!/<<: \*host/.test(subBlock2), `关闭后本订阅不再继承锚点（实际 ${lineOf(subBlock2, /override:/)}）`);
    ok(/additional-prefix: "百度直连\/"/.test(subBlock2), `关闭继承时本地 override 键保留（实际 ${lineOf(subBlock2, /override:/)}）`);
    okEq(core.state.raw.split('\n').find(l => /^混淆覆写:/.test(l)), defLineOff,
      '关闭单个订阅时顶层定义块逐字不变（不得被掏空成 {  }）');
    ok(!/\{\s*\}/.test(core.state.raw.split('\n').find(l => /^混淆覆写:/.test(l)) || 'x'), '定义块里没有留下空映射');
    // 取消回退：新建的定义块无人引用时整块退回，不留孤儿键
    const beforeCancel = core.state.raw;
    editBtn().click();
    const row3 = obfRow();
    row3.querySelector('.switch input').checked = true;
    row3.querySelector('.switch input').dispatchEvent(new window.Event('change'));
    ok(/override: \{[^}]*additional-prefix/.test(core.state.raw), '已有本地 override 行不受开关拨动影响（绑定待发保存）');
    findBtn('取消').click();
    ok(core.state.raw === beforeCancel, '取消关闭编辑器后配置文本回到打开前（不留下未提交的绑定）');
    // 取消回退：本轮新建、且最终没人继承的定义块整块退回，不留孤儿顶层键
    setCfg(RAW0);
    flow.renderSubs(box);
    editBtn().click();
    const row4 = obfRow();
    row4.querySelector('.switch input').checked = true;
    row4.querySelector('.switch input').dispatchEvent(new window.Event('change'));
    ok(/^混淆覆写: &host\b/m.test(core.state.raw), '开启开关即新建顶层定义块（未保存也可见，便于直接改值）');
    findBtn('取消').click();
    ok(!/混淆覆写:/.test(core.state.raw), '取消后无人继承的新建定义块整体退回，不留孤儿键');
    // 添加订阅（全新条目）同样可用：开关建定义块 + 新条目写成继承形式
    setCfg(RAW0);
    flow.renderSubs(box);
    [...box.querySelectorAll('button')].find(b => /添加订阅/.test(b.textContent)).click();
    const nameEl = document.querySelector('#sheetContent input');
    nameEl.value = '新订阅';
    nameEl.dispatchEvent(new window.Event('input'));
    // 字段控件在 change/blur 时才写回模型，所以派发 change；按 .f-label 精确定位订阅链接行。
    const urlRow = [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => /^订阅链接/.test(((r.querySelector('.f-label') || {}).textContent || '').trim()));
    const urlEl = urlRow && urlRow.querySelector('input');
    if (!urlEl) throw new Error('未找到订阅链接输入框');
    urlEl.value = 'https://example.com/new';
    urlEl.dispatchEvent(new window.Event('change'));
    urlEl.dispatchEvent(new window.Event('blur'));
    const rNew = obfRow();
    okEq(rNew.querySelector('.switch input').checked, false, '新建订阅默认未开启混淆覆写');
    rNew.querySelector('.switch input').checked = true;
    rNew.querySelector('.switch input').dispatchEvent(new window.Event('change'));
    ok(/^混淆覆写: &host\b/m.test(core.state.raw), '新建订阅开启开关时也自动建定义块');
    findBtn('加入待保存').click();
    const newBlock = blockOf(core.state.raw, /^  新订阅:/, /^rules:/);
    ok(/override: \{ ?<<: \*host ?\}/.test(newBlock),
      `新订阅保存为继承定义块（实际 ${JSON.stringify((newBlock.match(/override:.*/) || ['无'])[0])}）`);
    core.state.cfg = (core.parseConfigText(core.state.raw) || {}).obj;
    flow.renderSubs(box);
    const newTags = [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === '新订阅')
      .querySelectorAll('.ep-title .badge');
    okEq([...newTags].map(b => b.textContent).join(','), 'v.qq.com,http', '新建订阅保存后即带混淆域名徽章');
  } catch (e) {
    ok(false, '混淆覆写开关流程执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    Object.assign(core.state, prev);
    core.closeSheet();
    box.remove();
  }
}

// ---------- 10. 定义块已存在：直接继承、点值改混淆（全局生效）、纯继承订阅摘除字段 ----------
{
  const core = window.MB.core, flow = window.MB.flow, Y = window.jsyaml;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  try {
    core.state.raw = [
      'mixed-port: 7890',
      `混淆覆写: &host { override-expr: ['.servername = "v.qq.com"', '.sni = .servername'] }`,
      'proxy-providers:',
      '  CNS订阅:',
      '    type: http',
      '    url: "https://example.com/b"',
      '    override: { additional-prefix: "CNS/", <<: *host }',
      '  免流节点:',
      '    type: file',
      '    path: ./proxies/m.yaml',
      '    override: { <<: *host }',
      '',
    ].join('\n');
    core.state.cfg = (core.parseConfigText(core.state.raw) || {}).obj;
    core.state.cfgError = null; core.state.dirty = false;
    const rowTags = (name) => [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === name)
      .querySelectorAll('.ep-title .badge');
    flow.renderSubs(box);
    okEq([...rowTags('CNS订阅')].map(b => b.textContent).join(','), 'v.qq.com,http',
      '继承已有锚点的订阅显示 .servername 值徽章（已有定义块不重复新建）');
    okEq([...rowTags('免流节点')].map(b => b.textContent).join(','), 'v.qq.com,file',
      '只有 <<: *host 的订阅同样识别为继承');
    const beforeLines = core.state.raw.split('\n').length;
    okEq(beforeLines, 12, '基线文本行数（含末尾空行）');
    const edit = (name) => [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === name)
      .querySelector('.ep-acts .mini-btn').click();
    const obfRowEl = () => [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
    const findBtn2 = (t) => [...document.querySelectorAll('#sheetFooter button, #sheetContent button')]
      .find(b => (b.textContent || '').trim() === t);
    edit('CNS订阅');
    const r1 = obfRowEl();
    okEq(r1.querySelector('.switch input').checked, true, '已有继承的订阅打开编辑器即还原为开启');
    okEq(r1.querySelector('input.obf-chip').value, 'v.qq.com', '输入框显示当前混淆域名');
    // 直接在右侧输入框改（失焦/回车触发 change）→ 改的是顶层定义块，全部继承者一起变
    const chip1 = r1.querySelector('input.obf-chip');
    chip1.value = ' mq.qq.com ';
    chip1.dispatchEvent(new window.Event('change'));
    ok(/\.servername = "mq\.qq\.com"/.test(core.state.raw), '定义块里的 .servername 已改写');
    ok(!/\.servername = "v\.qq\.com"/.test(core.state.raw), '旧值不再残留');
    ok(/\.sni = \.servername/.test(core.state.raw), '定义块其它表达式原样保留（保结构改写）');
    ok(/^混淆覆写: &host \{.*\}$/m.test(core.state.raw), '已有 flow 单行风格不被打散');
    ok(/override: \{ additional-prefix: "CNS\/", <<: \*host \}/.test(core.state.raw),
      '订阅文本未被值修改动过（仍只有本地键 + 继承）');
    flow.renderSubs(box);
    okEq([...rowTags('CNS订阅')].map(b => b.textContent).join(','), 'mq.qq.com,http',
      '改定义块后继承订阅的徽章值同步更新');
    okEq([...rowTags('免流节点')].map(b => b.textContent).join(','), 'mq.qq.com,file',
      '另一个继承订阅同步反映新值（全局一处维护）');
    // 只改输入框内容、没有触发提交（失焦/回车）时不写入定义块
    edit('CNS订阅');
    obfRowEl().querySelector('input.obf-chip').value = 'zzz.com';
    ok(!/zzz\.com/.test(core.state.raw), '未提交（未失焦/回车）时不写入定义块');
    ok(/\.servername = "mq\.qq\.com"/.test(core.state.raw), '取消后定义块保持原值');
    // 纯继承订阅关闭继承：override 全靠锚点 → 连键行一起摘除，不留空字段
    edit('免流节点');
    const r2 = obfRowEl();
    r2.querySelector('.switch input').checked = false;
    r2.querySelector('.switch input').dispatchEvent(new window.Event('change'));
    findBtn2('加入待保存').click();
    const ls = core.state.raw.split('\n');
    const from = ls.findIndex(l => /^  免流节点:/.test(l));
    const body = ls.slice(from).join('\n');
    ok(!/^ *override:/m.test(body), `纯继承的 override 摘除后不留空字段（实际 ${JSON.stringify((body.match(/^ *override:.*$/m) || ['无'])[0])}）`);
    ok(/additional-prefix: "CNS\/", <<: \*host/.test(core.state.raw), '其它订阅的继承关系不受影响');
    ok(/^混淆覆写: &host \{/m.test(core.state.raw), '定义块保留（还有人继承）');
    flow.renderSubs(box);
    okEq([...rowTags('免流节点')].map(b => b.textContent).join(','), 'file', '摘除继承后该订阅不再有混淆徽章');
    // 原样保存不该重排锚点：已继承的订阅打开后直接点「加入待保存」，文本应零变化
    const rawStable = core.state.raw;
    edit('CNS订阅');
    okEq(obfRowEl().querySelector('.switch input').checked, true, '仍继承的订阅开关态还原为开启');
    findBtn2('加入待保存').click();
    okEq(core.state.raw, rawStable, '未做改动时保存不重写锚点行（不发多余的摘除/绑定操作）');
  } catch (e) {
    ok(false, '混淆覆写定义块流程执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    Object.assign(core.state, prev);
    core.closeSheet();
    box.remove();
  }
}

// ---------- 11. 真实示例配置：徽章判定与文件内容同源（订阅增删改名都不用改这条测试）----------
{
  const core = window.MB.core, flow = window.MB.flow, Y = window.jsyaml;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  try {
    const real = fs.readFileSync(path.join(ROOT, 'data/config.yaml'), 'utf8');
    seedCfg(core, real);
    flow.renderSubs(box);

    // 期望值从文本自身推出：顶层锚点名 + 定义块里的 .servername，以及每个订阅块是否继承该锚点。
    const anchor = (real.match(/^混淆覆写: *(&[A-Za-z0-9_-]+)?/m) || [])[1] || '';
    // 只在「混淆覆写」定义块内找 .servername，避免读到别处的同名赋值
    const defBlock = (real.match(/^混淆覆写:.*(?:\n[ \t]+.*)*/m) || [''])[0];
    const sni = (defBlock.match(/\.servername *= *["']([^"']+)["']/) || [])[1] || '';
    ok(!!anchor, `内置配置的「混淆覆写」键自带锚点定义（实际 ${anchor || '无'}）`);
    ok(!!sni, `定义块里有 .servername 值（实际 ${sni || '无'}）`);
    const entryBlock = (name) => {
      const ls = real.split('\n');
      const from = ls.findIndex(l => l === `  ${name}:` || l.startsWith(`  ${name}: `));
      if (from < 0) return '';
      let to = ls.length;
      for (let i = from + 1; i < ls.length; i++) if (/^\S/.test(ls[i]) || /^  [^ \n][^:]*:\s*$/.test(ls[i])) { to = i; break; }
      return ls.slice(from, to).join('\n');
    };
    const inherits = (name) => new RegExp('override:[^\\n]*<<: *\\*' + anchor.replace('&', '') + '\\b').test(entryBlock(name))
      || new RegExp('override:\\s*\\n(?:[ ]+[^\\n]*\\n)*?[ ]+<<: *\\*' + anchor.replace('&', '') + '\\b').test(entryBlock(name));
    const names = Object.keys((core.state.cfg && core.state.cfg['proxy-providers']) || {});
    ok(names.length >= 2, `内置配置至少有 2 个订阅可判定（实际 ${names.length}）`);
    const badgeOf = (name) => {
      const row = [...box.querySelectorAll('.rule-item.ep-row')]
        .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === name);
      return [...(row || document.createElement('div')).querySelectorAll('.ep-title .badge')].map(b => b.textContent);
    };
    const inh = names.filter(inherits);
    ok(inh.length >= 1, `内置配置里至少有一个订阅继承 *${anchor.replace('&', '')}（实际 ${inh.join('/') || '无'}）`);
    names.forEach(n => {
      const tags = badgeOf(n);
      ok(tags.length >= 1, `${n}：渲染出行内徽章（实际 ${JSON.stringify(tags)}）`);
      ok(/^(http|file|inline)$/.test(tags[tags.length - 1]), `${n}：末位仍是类型徽章（实际 ${JSON.stringify(tags)}）`);
      if (inherits(n)) okEq(tags[0], sni, `${n}：继承定义块 → 首位徽章就是生效的 .servername`);
      else ok(!tags.includes(sni), `${n}：未继承定义块 → 不显示混淆域名徽章（实际 ${JSON.stringify(tags)}）`);
    });
  } catch (e) {
    ok(false, '真实配置混淆徽章测试执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    Object.assign(core.state, prev);
    core.closeSheet();
    box.remove();
  }
}

// ---------- 12. 链式（单条目）定义块：读值 / 改值 / 表达式单行省略号 ----------
{
  const core = window.MB.core, flow = window.MB.flow, Y = window.jsyaml;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  // 一个条目里串 4 段赋值；含 |= 运算符（不能被当成链分隔）与括号内的 select 竖线
  const CHAIN = '.servername = "x.com" | .sni = .servername | .tags |= (unique | sort)'
    + ' | (select(.network == "ws") | .["ws-opts"].headers.Host) = .servername';
  try {
    const raw = [
      `混淆覆写: &host { override-expr: ['${CHAIN}'] }`,
      'mixed-port: 7890',
      'proxy-providers:',
      '  免流订阅:',
      '    type: http',
      '    url: "https://example.com/a"',
      '    override: { additional-prefix: "ML/", <<: *host }',
      'rules:',
      '  - MATCH,DIRECT',
      '',
    ].join('\n');
    seedCfg(core, raw);
    flow.renderSubs(box);
    const row = [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === '免流订阅');
    const tags = [...row.querySelectorAll('.ep-title .badge')].map(b => b.textContent);
    okEq(tags.join(','), 'x.com,http', '链式条目里的 .servername 照样读得出（|= 与括号内竖线没被误当链分隔）');

    row.querySelector('.ep-acts .mini-btn').click();   // ✎ 打开编辑
    const obfRow = [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
    okEq(obfRow.querySelector('input.obf-chip').value, 'x.com', '开关旁的输入框读链式定义块');
    const code = [...document.querySelectorAll('#sheetContent .rule-item code')]
      .find(c => /\.servername/.test(c.textContent || ''));
    const cs = (code.getAttribute('style') || '').replace(/\s+/g, '');
    ok(/white-space:nowrap/.test(cs) && /text-overflow:ellipsis/.test(cs) && /overflow:hidden/.test(cs),
      `表达式过长单行截断打点，不再折行（实际 ${cs}）`);
    ok(!/pre-wrap|break-all/.test(cs), '折行相关样式已移除');
    ok(String(code.title).startsWith(CHAIN) && /继承 \*host/.test(code.title),
      `继承行的 title 保留完整表达式并标注来源（实际 ${JSON.stringify(String(code.title).slice(-60))}）`);
    okEq((Y.load(raw)['混淆覆写']['override-expr'] || []).length, 1, '定义块写成一条链式表达式（单条目）');

    // 点值改混淆域名：链内原地替换命中的那一段，其余段与串接原样保留
    const chip9 = obfRow.querySelector('input.obf-chip');
    okEq(chip9.value, 'x.com', '输入框预填链式条目里生效的 .servername');
    chip9.value = 'mq.com';
    chip9.dispatchEvent(new window.Event('change'));
    const defLine = (core.state.raw.match(/^混淆覆写:.*$/m) || [''])[0];
    ok(defLine.includes('.servername = "mq.com" | .sni = .servername'),
      `链内改值不拆条、不叠条（实际 ${defLine.slice(0, 120)}…）`);
    ok(defLine.includes('.tags |= (unique | sort)') && defLine.includes('(select(.network == "ws")'),
      '链的其余段原样保留');
    okEq((defLine.match(/\.servername *= *"/g) || []).length, 1, '整条链里只剩一条 .servername 赋值');
    core.state.cfg = (core.parseConfigText(core.state.raw) || {}).obj;
    flow.renderSubs(box);
    const row2 = [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === '免流订阅');
    okEq([...row2.querySelectorAll('.ep-title .badge')].map(b => b.textContent).join(','), 'mq.com,http',
      '链式定义块改值后徽章同步');
  } catch (e) {
    ok(false, '链式定义块测试执行异常：' + (e && e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : String(e)));
  } finally {
    Object.assign(core.state, prev);
    core.closeSheet();
    box.remove();
  }
}

// ---------- 13. 继承来的表达式只读：删除它不得掏空顶层定义块（历史 bug 回归）----------
{
  const core = window.MB.core, flow = window.MB.flow, Y = window.jsyaml;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  const CHAIN = '.servername = "v.qq.com" | .sni = .servername | (select(.network == "ws") | .["ws-opts"].headers.Host) = .servername';
  const raw = [
    `混淆覆写: &host { override-expr: ['${CHAIN}'] }`,
    'mixed-port: 7890',
    'proxy-providers:',
    '  免流订阅:',
    '    type: http',
    '    url: "https://example.com/a"',
    '    override: { additional-prefix: "免流订阅/", <<: *host }',
    'rules:',
    '  - MATCH,DIRECT',
    '',
  ].join('\n');
  const setCfg = () => {
    seedCfg(core, raw);
  };
  const lineOf = (text, re) => (String(text).split('\n').find(l => re.test(l)) || '').trim();
  const blockOf = (text, fromRe, toRe) => {
    const ls = String(text).split('\n');
    const i = ls.findIndex(l => fromRe.test(l));
    if (i < 0) return '';
    let j = i + 1;
    while (j < ls.length && !toRe.test(ls[j])) j++;
    return ls.slice(i, j).join('\n');
  };
  try {
    document.body.append(box);
    const a = Y.load(raw);
    const b = (core.parseConfigText(raw) || {}).obj;
    setCfg();
    flow.renderSubs(box);
    box.querySelector('.rule-item.ep-row .ep-acts .mini-btn').click();
    const rows = [...document.querySelectorAll('#sheetContent .rule-item')];
    const row0 = rows.find(r => r.querySelector('code'));
    ok(!!row0, '继承的表达式仍然列出来（让用户看到本订阅实际生效内容）');
    okEq([...row0.querySelectorAll('button')].map(b => b.textContent).join(','), '',
      `继承行不给 ✎/×（实际 ${JSON.stringify([...row0.querySelectorAll('button')].map(b => b.textContent))}）`);
    okEq([...row0.querySelectorAll('.badge')].map(b => b.textContent).join(','), '继承', '继承行带「继承」标记');
    ok([...document.querySelectorAll('#sheetContent .f-desc')].some(d => /继承 \*host/.test(d.textContent)),
      '全继承时列出说明：这些表达式由顶层定义块统一维护');
    // 点继承行只提示，不打开编辑器、不改源码
    row0.querySelector('code').click();
    ok((document.getElementById('toast') || {}).hidden !== false || /混淆覆写/.test((document.getElementById('toast') || {}).textContent),
      '点继承行给出引导提示');
    ok(!/编辑表达式/.test(document.querySelector('#sheetContent h3') ? document.querySelector('#sheetContent h3').textContent : ''),
      '没有为继承行打开表达式编辑器');
    okEq(core.state.raw, raw, '点继承行不改源码');
    [...document.querySelectorAll('#sheetFooter button, #sheetContent button')].find(b => /加入待保存/.test(b.textContent)).click();
    ok(core.state.raw.includes(`混淆覆写: &host { override-expr: ['${CHAIN}'] }`),
      `原样保存不掏空定义块（实际 ${JSON.stringify((core.state.raw.split('\n')[0] || '').slice(0, 70))}…）`);
    okEq(core.state.raw, raw, '未做改动时保存文本零变化');
    // 两个订阅都继承 *host：关掉其中一个的开关，定义块与另一个订阅都不许受影响
    const raw2 = raw.replace('    override: { additional-prefix: "免流订阅/", <<: *host }',
      '    override: { additional-prefix: "免流订阅/", <<: *host }\n'
      + '  备用订阅:\n    type: http\n    url: "https://example.com/b"\n'
      + '    override: { additional-prefix: "备用订阅/", <<: *host }');
    core.closeSheet();
    seedCfg(core, raw2);
    flow.renderSubs(box);
    const subRows = [...box.querySelectorAll('.rule-item.ep-row')];
    ok(subRows.length >= 2, `列表里列出了两个继承订阅（实际 ${subRows.length} 行）`);
    subRows[1].querySelector('.ep-acts .mini-btn').click();   // 第二个订阅的「编辑」
    const r2 = [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
    ok(!!r2, '第二个订阅的编辑器里有混淆覆写开关行');
    if (!r2) throw new Error('编辑器里找不到开关行');
    const sw = r2.querySelector('.switch input');
    okEq(sw.checked, true, '第二个订阅按继承显示开启');
    const defBefore = core.state.raw.split('\n').find(l => /^混淆覆写:/.test(l));
    sw.checked = false;
    sw.dispatchEvent(new window.Event('change'));
    [...document.querySelectorAll('#sheetFooter button, #sheetContent button')].find(b => /加入待保存/.test(b.textContent)).click();
    okEq(core.state.raw.split('\n').find(l => /^混淆覆写:/.test(l)), defBefore,
      `关掉一个订阅的继承不改定义块（实际 ${JSON.stringify((core.state.raw.split('\n').find(l => /^混淆覆写:/.test(l)) || '').slice(0, 60))}…）`);
    okEq(core.lastSaveLayer, 'surgical', '摘单个订阅继承仍走手术层，不整块重排');
    const subKeep = blockOf(core.state.raw, /^  免流订阅:/, /^  备用订阅:/);
    ok(/<<: \*host/.test(subKeep), '另一个订阅的继承关系保持不变');
    const subOff = blockOf(core.state.raw, /^  备用订阅:/, /^rules:/);
    ok(!/<<: \*host/.test(subOff), '被关掉的那个订阅不再继承');
    ok(/additional-prefix: "备用订阅\/"/.test(subOff), `解除继承后本地键原样保留（实际 ${lineOf(subOff, /override:/)}）`);

    // 定义块已被旧版本掏空成 {  } 时：重新填写混淆域名要把表达式补回去
    const emptied = raw.replace(`{ override-expr: ['${CHAIN}'] }`, '{  }');
    core.closeSheet();
    seedCfg(core, emptied);
    flow.renderSubs(box);
    [...box.querySelectorAll('.rule-item.ep-row .ep-acts .mini-btn')][0].click();
    const obfRow = [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
    okEq(obfRow.querySelector('.switch input').checked, true, '定义块空了但 <<: *host 还在 → 开关仍为开启');
    okEq(obfRow.querySelector('input.obf-chip').value, '', '空定义块输入框为空（占位显示「未设置」）');
    const chipE = obfRow.querySelector('input.obf-chip');
    chipE.value = 'v.qq.com';
    chipE.dispatchEvent(new window.Event('change'));
    ok(/^混淆覆写: &host \{ override-expr: \['\.servername = "v\.qq\.com"/.test(core.state.raw.split('\n')[0]),
      `重新填写把表达式补回定义块的 {} 里、内侧空格归一（实际 ${JSON.stringify((core.state.raw.split('\n')[0] || '').slice(0, 60))}…）`);
    okEq((Y.load(core.state.raw)['混淆覆写']['override-expr'] || []).length, 1, '补回后仍是一个条目');
    ok(core.state.raw.includes('<<: *host'), '订阅的继承关系保持不变');

    // 只重新拨开关（不点值徽章）也要把被掏空的定义块补齐
    core.closeSheet();
    seedCfg(core, emptied);
    flow.renderSubs(box);
    [...box.querySelectorAll('.rule-item.ep-row .ep-acts .mini-btn')][0].click();
    const r3 = [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
    const sw3 = r3.querySelector('.switch input');
    sw3.checked = false; sw3.dispatchEvent(new window.Event('change'));
    sw3.checked = true; sw3.dispatchEvent(new window.Event('change'));
    ok(/\.servername = "v\.qq\.com"/.test(core.state.raw.split('\n')[0]),
      `重新开启开关即补齐被掏空的定义块（实际 ${JSON.stringify((core.state.raw.split('\n')[0] || '').slice(0, 90))}…）`);
    okEq(r3.querySelector('input.obf-chip').value, 'v.qq.com', '补齐后输入框显示生效混淆域名');
    ok(!/\{  \}/.test(core.state.raw), '不再残留空的 {  } 定义块');
  } catch (e) {
    ok(false, '继承表达式只读回归执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    Object.assign(core.state, prev);
    core.closeSheet();
    box.remove();
  }
}

// ---------- 10. 钉钉直连两种写法按字段路径互斥（改过值的写法也能被替换） ----------
{
  const core = window.MB.core, flow = window.MB.flow;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  try {
    box.id = 'p10-box';
    document.body.append(box);
    seedCfg(core, [
      'mixed-port: 7890',
      'proxy-providers:',
      '  百度直连:',
      '    type: http',
      '    url: "https://example.com/a"',
      '    override: { override-expr: [\'.path = "@测试"\', \'.name = .name + "x"\'] }',
      'rules:',
      '  - MATCH,DIRECT',
      '',
    ].join('\n'));
    flow.renderSubs(box);
    [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === '百度直连')
      .querySelector('.ep-acts .mini-btn').click();
    const exprList = () => [...document.querySelectorAll('#sheetContent .rule-item code')].map(c => c.textContent.trim());
    const presetBtn = (t) => [...document.querySelectorAll('#sheetContent button.btn.sm')].find(b => (b.textContent || '').trim() === t);
    ok(exprList().includes('.path = "@测试"'), '前提：写法一的值已被改成 @测试');
    presetBtn('钉钉直连写法二').click();
    let l = exprList();
    ok(/原内容：\.path = \"@测试\"/.test(document.getElementById('toast')?.textContent || ''), `切到写法二：提示显示被替换的原内容（实际 ${document.getElementById('toast')?.textContent}）`);
    ok(!l.some(e => /^\.path\b/.test(e)), `点写法二：同字段路径 .path 的旧表达式（含改过的值）被替换掉（实际 ${JSON.stringify(l)}）`);
    ok(l.includes('.headers["With-At"] = "gw.alicdn.com"'), '点写法二：写法二表达式已填入');
    ok(l.includes('.name = .name + "x"'), '点写法二：其它字段的表达式原样保留');
    presetBtn('钉钉直连写法一').click();
    l = exprList();
    ok(l.includes('.path = "@gw.alicdn.com"'), `点写法一：写法一表达式已填入（实际 ${JSON.stringify(l)}）`);
    ok(!l.some(e => /With-At/.test(e)), '点写法一：写法二的表达式被替换掉');
    ok(l.includes('.name = .name + "x"'), '点写法一：其它字段的表达式仍保留');
    presetBtn('钉钉直连写法一').click();
    ok(JSON.stringify(exprList()) === JSON.stringify(l), '重复点同一写法：列表不变');
    ok(/这些表达式已在列表中/.test(document.body.textContent || ''), '重复点同一写法：提示「这些表达式已在列表中」');
    // 改过值的写法一（.path = "@测试"）再点写法一：同一写法，提示已在列表中，列表不变
    core.closeSheet();
    seedCfg(core, [
      'mixed-port: 7890', 'proxy-providers:', '  百度直连:', '    type: http', '    url: "https://example.com/a"',
      '    override: { override-expr: [\'.path = "@测试"\', \'.name = .name + "x"\'] }', 'rules:', '  - MATCH,DIRECT', '',
    ].join('\n'));
    flow.renderSubs(box);
    [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === '百度直连')
      .querySelector('.ep-acts .mini-btn').click();
    await tick(350);
    const before2 = JSON.stringify(exprList());
    presetBtn('钉钉直连写法一').click();
    ok(JSON.stringify(exprList()) === before2, `改过值的写法一再点写法一：列表不变（实际 ${JSON.stringify(exprList())}）`);
    ok(/这些表达式已在列表中/.test(document.body.textContent || ''), '改过值的写法一再点写法一：提示「这些表达式已在列表中」');
    // 百度直连订阅不显示「免流混淆覆写」；改别名后即时显示
    const obfRowOf = () => [...document.querySelectorAll('#sheetContent .f-row')]
      .find(r => ((r.querySelector('.f-label') || {}).textContent || '').trim().startsWith('免流混淆覆写'));
    const nameIn = document.querySelector('#sheetContent input[placeholder^="订阅别名"]');
    okEq(nameIn && nameIn.value, '百度直连', '前提：别名为百度直连');
    ok(!!obfRowOf() && obfRowOf().parentElement.hidden === true, '百度直连订阅不显示「免流混淆覆写」');
    nameIn.value = '其它订阅';
    nameIn.dispatchEvent(new window.Event('input'));
    ok(obfRowOf().parentElement.hidden === false, '改别名为非百度直连后「免流混淆覆写」立即显示');
    nameIn.value = '百度直连';
    nameIn.dispatchEvent(new window.Event('input'));
  } catch (e) {
    ok(false, '钉钉直连互斥回归执行异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    Object.assign(core.state, prev);
    core.closeSheet();
    box.remove();
  }
}

// ---------- 汇总 ----------
console.error = realError;
clearTimeout(watchdog);
fs.rmSync(tmp, { recursive: true, force: true });

// ---------- 11. 取消继承后改表达式：不得串到其它继承同一锚点的订阅 ----------
{
  const core = window.MB.core, flow = window.MB.flow;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  try {
    box.id = 'p11-box';
    document.body.append(box);
    seedCfg(core, [
      '混淆覆写: &host', '  override-expr:', '    - \'.servername = "a.com"\'', '    - \'.sni = .servername\'',
      'proxy-providers:', '  A:', '    type: http', '    url: "https://example.com/a"', '    override:', '      <<: *host',
      '  B:', '    type: http', '    url: "https://example.com/b"', '    override:', '      <<: *host',
      'rules:', '  - MATCH,DIRECT', '',
    ].join('\n'));
    flow.renderSubs(box);
    const sheet = () => document.getElementById('sheetContent');
    const openSub = async (name) => {
      [...box.querySelectorAll('.rule-item.ep-row')].find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === name)
        .querySelector('.ep-acts .mini-btn').click();
      await tick(350);
    };
    const submit = async () => {
      const b = [...document.querySelectorAll('button')].filter(x => (x.textContent || '').trim() === '加入待保存');
      b[b.length - 1].click(); await tick(400);
    };
    const blockOf = (name) => {
      const L = core.state.raw.split('\n');
      const i = L.findIndex(l => l === '  ' + name + ':');
      const j = L.findIndex((l, k) => k > i && /^\S|^  \S/.test(l));
      return L.slice(i, j < 0 ? L.length : j).join('\n');
    };
    // 同一次编辑：先 × 取消继承（不先保存），再改表达式，再提交
    await openSub('A');
    [...sheet().querySelectorAll('.chip')].find(c => /override · 继承/.test(c.textContent)).querySelector('button.x').click();
    await tick(100);
    const row = [...sheet().querySelectorAll('.rule-item')].filter(r => r.querySelector('code'))
      .find(r => /servername/.test(r.querySelector('code').textContent));
    row.querySelector('code').click();
    await tick(400);
    const vIn = [...document.querySelectorAll('input')].find(e => /^true \/ /.test(e.placeholder || ''));
    ok(!!vIn, '前提：打开表达式编辑器');
    if (vIn) {
      vIn.value = '"b.com"';
      vIn.dispatchEvent(new window.Event('input', { bubbles: true }));
      vIn.dispatchEvent(new window.Event('change', { bubbles: true }));
    }
    await tick(150);
    await submit();
    await submit();
    ok(core.anchorDefValue(core.state.raw, 'host') && core.anchorDefValue(core.state.raw, 'host')['override-expr'][0] === '.servername = "a.com"',
      `取消继承后改 A 的表达式：锚点定义不得被改（实际 ${JSON.stringify(core.anchorDefValue(core.state.raw, 'host'))}）`);
    ok(/<<: \*host/.test(blockOf('B')) && !/b\.com/.test(blockOf('B')), `B 仍继承锚点且不含改动（实际 ${blockOf('B')}）`);
    ok(/b\.com/.test(blockOf('A')) && !/<<: \*host/.test(blockOf('A')), `A 取消继承并保留新表达式（实际 ${blockOf('A')}）`);
  } catch (e) {
    fails.push('第 11 节异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    try { core.closeSheet(); } catch (e) { /* ignore */ }
    box.remove();
    core.state.raw = prev.raw; core.state.cfg = prev.cfg; core.state.cfgError = prev.err; core.state.dirty = prev.dirty;
  }
}

// ---------- 12. 重新开启免流混淆覆写：删掉本订阅残留的表达式副本，只继承锚点 ----------
{
  const core = window.MB.core, flow = window.MB.flow;
  const box = document.createElement('div');
  const prev = { raw: core.state.raw, cfg: core.state.cfg, err: core.state.cfgError, dirty: core.state.dirty };
  try {
    box.id = 'p12-box';
    document.body.append(box);
    seedCfg(core, [
      '混淆覆写: &host', '  override-expr:', '    - \'.servername = "vip.iqiyi.com"\'', '    - \'.sni = .servername\'',
      'proxy-providers:', '  CNS订阅:', '    type: http', '    url: "https://example.com/c"',
      '    override: { additional-prefix: "CNS订阅/", override-expr: [\'.servername = "测试"\'] }',
      'rules:', '  - MATCH,DIRECT', '',
    ].join('\n'));
    flow.renderSubs(box);
    [...box.querySelectorAll('.rule-item.ep-row')]
      .find(r => ((r.querySelector('.ep-name') || {}).textContent || '') === 'CNS订阅')
      .querySelector('.ep-acts .mini-btn').click();
    await tick(350);
    const sw = document.querySelector('#sheetContent .obf-ctl input[type="checkbox"]');
    ok(!!sw && !sw.checked, '前提：CNS订阅未继承免流混淆覆写');
    if (sw) { sw.click(); await tick(150); }
    const shown = [...document.querySelectorAll('#sheetContent .rule-item code')].map(c => c.textContent.trim());
    ok(shown.some(t => /vip\.iqiyi\.com/.test(t)) && !shown.some(t => /测试/.test(t)),
      `开启后表达式列表立即变为锚点的继承表达式（实际 ${JSON.stringify(shown)}）`);
    const bt = [...document.querySelectorAll('button')].filter(x => (x.textContent || '').trim() === '加入待保存');
    bt[bt.length - 1].click();
    await tick(400);
    const L = core.state.raw.split('\n');
    const i = L.findIndex(l => l === '  CNS订阅:');
    const j = L.findIndex((l, k) => k > i && /^\S|^  \S/.test(l));
    const blk = L.slice(i, j < 0 ? L.length : j).join('\n');
    ok(/<<: \*host/.test(blk) || /<<:\s*\*host/.test(blk), `开启后继承锚点（实际 ${blk}）`);
    ok(!/override-expr/.test(blk), `开启后本地表达式副本已删除（实际 ${blk}）`);
    ok(/additional-prefix/.test(blk), `其它本地键保留（实际 ${blk}）`);
    ok(core.anchorDefValue(core.state.raw, 'host')['override-expr'][0] === '.servername = "vip.iqiyi.com"', '锚点定义不变');
  } catch (e) {
    fails.push('第 12 节异常：' + (e && e.message ? e.message : String(e)));
  } finally {
    try { core.closeSheet(); } catch (e) { /* ignore */ }
    box.remove();
    core.state.raw = prev.raw; core.state.cfg = prev.cfg; core.state.cfgError = prev.err; core.state.dirty = prev.dirty;
  }
}

const summary = (label, okFlag) => `  ${okFlag ? 'ok  ' : 'FAIL'} - ${label}`;
if (errors.length) {
  fails.unshift(`运行时报错：${errors.slice(0, 6).join(' | ')}`);
}
if (fails.length) {
  console.log(`ui-render regression: FAIL (${pass} passed, ${fails.length} failed)`);
  fails.forEach((f) => console.log(summary(f, false)));
  process.exit(1);
}
console.log(`ui-render regression: PASS (${pass} checks)`);
process.exit(0);
