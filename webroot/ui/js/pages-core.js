// ============================================================
// 内核管理：下载 / 切换 / 导入 / Geo 数据
// ============================================================
import { h, state, badge, note, groupTitle, card, ntoast, confirmSheet, openSheet, closeSheet, setSheetFooter, cmdline, switchCtl, shell, uiToast, parseJsonLoose, REMOTE, WORKDIR } from './core.js';
import { uploadKernelBinary } from './kernelsu.js';

let busyFlag = false;
function busy(v, msg) {
  busyFlag = v;
  document.querySelectorAll('[data-busy]').forEach(b => {
    b.disabled = v;
    if (v && msg && b.dataset.busytemp) b.textContent = msg;
  });
}

// ---------- 镜像配置 ----------
const MIRRORS = [
  ['direct',  '直连 GitHub',  '不经过镜像，直连 github.com（默认）'],
  ['auto',    '自动优选',     '按 ghfast.top → gh-proxy.com → ghproxy.net → moeyy → v6.gh-proxy.org 顺序尝试，失败自动切换'],
  ['ghfast',  'ghfast.top',   'https://ghfast.top/'],
  ['v6proxy', 'v6.gh-proxy.org', 'https://v6.gh-proxy.org/'],
  ['ghcom',   'gh-proxy.com', 'https://gh-proxy.com/'],
  ['ghproxy', 'ghproxy.net',  'https://ghproxy.net/'],
  ['moeyy',   'moeyy',        'https://github.moeyy.xyz/'],
  ['custom',  '自定义镜像',   '自定义加速前缀，如 https://gh.xxxx.com/'],
];

// 镜像选择会话级缓存：重进内核页直接渲染，避免「加载中…」占位引起的跳动
let mirrorCache = null; // { key, custom }

const CHEV_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';

// Resource Management embeds this page inside an outer card; render its inner groups
// as outlined sections there, while keeping normal cards on the standalone core page.
function sectionCard(parent) {
  const c = card();
  if (parent.closest('.core-management-card')) {
    c.classList.remove('card');
    c.classList.add('core-management-section');
  }
  return c;
}

function mirrorCard(parent) {
  const c = sectionCard(parent);

  // 会话级缓存：重进内核页直接渲染，避免「加载中…」占位引起的跳动
  let currentKey = (mirrorCache && mirrorCache.key) || 'direct';
  let currentCustom = (mirrorCache && mirrorCache.custom) || '';

  const nameOf = k => { const m = MIRRORS.find(x => x[0] === k); return m ? m[1] : '直连 GitHub'; };
  const subOf = k => {
    const m = MIRRORS.find(x => x[0] === k);
    if (!m) return '';
    if (k === 'custom') return currentCustom ? `自定义前缀：${currentCustom}` : '未填写，等同直连 GitHub';
    return m[2];
  };

  const titleEl = h('div', { class: 'li-title' });
  const subEl = h('div', { class: 'li-sub' });
  const syncRow = () => { titleEl.textContent = nameOf(currentKey); subEl.textContent = subOf(currentKey); };

  // 只显示当前选择，点击后弹窗挑选（不再把所有镜像平铺在页面上）
  const row = h('div', { class: 'opt', style: 'cursor:pointer' },
    h('div', { class: 'li-main' }, titleEl, subEl),
    h('span', { style: 'width:14px;height:14px;color:var(--text-3);flex:none;display:inline-flex', html: CHEV_SVG }));
  const rowWrap = h('div', { class: 'optlist' }, row);
  row.onclick = openMirrorPicker;
  c.append(rowWrap);
  syncRow();

  function openMirrorPicker() {
    const close = openSheet('', h('div', { class: 'empty', text: '加载中…' }));
    let picked = currentKey;
    const customInput = h('input', {
      type: 'text', placeholder: 'https://gh.xxxx.com/（以 / 结尾）',
      value: currentCustom, style: 'width:100%',
    });
    const customWrap = h('div', { style: 'margin-top:10px' }, customInput);
    const listBox = h('div', { class: 'optlist' });

    function renderList() {
      listBox.innerHTML = '';
      MIRRORS.forEach(([key, name, sub]) => {
        const r = h('div', { class: `opt ${key === picked ? 'on' : ''}` },
          h('span', { class: 'radio' }),
          h('div', { class: 'li-main' },
            h('div', { class: 'li-title', text: name }),
            h('div', { class: 'li-sub', text: sub })));
        r.onclick = () => { picked = key; customWrap.style.display = key === 'custom' ? '' : 'none'; renderList(); };
        listBox.append(r);
      });
    }
    renderList();
    customWrap.style.display = picked === 'custom' ? '' : 'none';

    document.getElementById('sheetContent').replaceChildren(
      h('h3', { text: '下载加速镜像' }),
      h('div', { class: 'f-desc', style: 'margin-bottom:10px', text: '加速 GitHub 内核下载；仅对 GitHub 域名资源生效。选定项优先，失败后自动回退直连与其余镜像，单个镜像不通不会拖垮整次下载' }),
      listBox,
      customWrap);
    // 取消 / 确定放固定底栏（镜像列表较长，滚动时保持可见）
    setSheetFooter(
      h('button', { class: 'btn block', text: '取消', onclick: () => close() }),
      h('button', { class: 'btn block pri', text: '确定', onclick: async () => {
        const v = (customInput.value || '').trim();
        await cmdline(`set mirror ${picked}`);
        if (picked === 'custom') await cmdline(`set mirror_custom ${v}`);
        currentKey = picked;
        if (picked === 'custom') currentCustom = v;
        mirrorCache = { key: currentKey, custom: currentCustom };
        syncRow();
        close();
        uiToast('已选择：' + nameOf(picked));
      } }));
  }

  // 后台对齐设备上的真实值（首帧已用缓存画好，不会闪跳）
  (async () => {
    const r = await cmdline('get mirror direct');
    const key = (r.stdout || '').trim() || 'direct';
    const cr = await cmdline('get mirror_custom ""');
    const curCustom = (cr.stdout || '').trim().replace(/^"|"$/g, '');
    mirrorCache = { key, custom: curCustom };
    if (key !== currentKey || curCustom !== currentCustom) {
      currentKey = key; currentCustom = curCustom; syncRow();
    }
  })();

  return c;
}

// Keep references to mounted kernel-management views so a completed download can
// update the version card even when its containing page is memoized and reused.
const mountedCoreViews = new Set();

// ---------- 下载进度 ----------
function fmtMB(b) {
  b = Number(b) || 0;
  if (b > 1048576 * 1024) return (b / 1073741824).toFixed(2) + ' GB';
  if (b > 1048576) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1024).toFixed(0) + ' KB';
}

async function runTask(cmd, sheetOpts) {
  // 关键：先挂进度弹窗（首帧「正在启动下载…」），再发命令——点击瞬间即有反馈；
  // 后端现在立即返回 started/ALREADY_RUNNING，弹窗拿到结果前先按“启动中”轮询，
  // 不再提前读旧下载状态。
  const sheet = progressSheet(sheetOpts);
  const r = await cmdline(cmd);
  const out = (r.stdout || '') + (r.stderr || '');
  if (out.includes('ALREADY_RUNNING')) { uiToast('下载已在进行中'); sheet.attachStatus(); return; }
  if (out.includes('PANEL_UPTODATE')) { sheet.close(); uiToast('✅ 本地面板已是最新，无需下载'); return; }
  if (out.includes('started')) { sheet.attachStatus(); return; }
  // 命令未能启动下载 → 关掉进度弹窗，展示错误
  sheet.close();
  const box = h('pre', { class: 'logbox', text: out || '启动下载失败' });
  openSheet('下载失败', box, h('button', { class: 'btn block pri', text: '关闭', style: 'margin-top:12px', onclick: () => closeSheet() }));
}

// 内核下载入口（默认弹窗配置即内核版）
function runDownload(args) { return runTask(`download-core ${args}`, { waitStarted: true, refreshCore: true }); }

// Geo 数据下载入口
function runGeoDownload() {
  return runTask('download-geo', {
    title: 'Geo 数据下载',
    statusCmd: 'download-geo-status',
    cancelCmd: 'download-geo-cancel',
    cancelText: '取消下载',
    infoLabel: '文件：',
    doneToast: '✅ Geo 数据更新完成',
    uptodateToast: '✅ Geo 数据已是最新，无需更新',
    refresh: false,
    waitStarted: true,
    stages: {
      downloading: '正在下载 Geo 数据…',
      done: '✅ Geo 数据更新完成',
      uptodate: '✅ Geo 数据已是最新，无需下载',
    },
  });
}

function progressSheet(opts) {
  const o = Object.assign({
    title: '内核下载',
    statusCmd: 'download-status',
    cancelCmd: 'download-cancel',
    infoLabel: '镜像：',
    doneToast: '✅ 内核安装完成',
    refresh: true,
    waitStarted: false,
    stages: {},
  }, opts);
  const stageText = Object.assign({
    downloading: '正在下载内核…',
    unpacking: '解压与安装…',
    done: '✅ 下载完成，内核已安装',
    uptodate: '✅ 内核已是最新版，无需下载',
    error: '❌ 下载失败',
    cancelled: '⏹ 已取消',
    idle: '空闲',
  }, o.stages);
  const stageEl = h('div', { style: 'font-size:15px;font-weight:700;margin-bottom:4px', text: '准备中…' });
  const subEl = h('div', { style: 'font-size:12.5px;color:var(--text-3);margin-bottom:14px', text: '' });
  const bar = h('div', { class: 'progress-line' }, h('i', { style: 'width:0%' }));
  const bytesEl = h('div', { style: 'display:flex;justify-content:space-between;margin-top:8px;font-size:12.5px;color:var(--text-2);font-family:ui-monospace,monospace' },
    h('span', { class: 'loaded', text: '0 KB' }), h('span', { class: 'pct', text: '0%' }));
  const infoEl = h('div', { style: 'margin-top:6px;font-size:12.5px;color:var(--text-3)', html: o.infoLabel + '—' });
  const logEl = h('pre', { class: 'logbox', style: 'max-height:120px;margin-top:10px;display:none' });
  const cancelBtn = h('button', { class: 'btn block danger', text: '取消下载', style: 'margin-top:14px', onclick: async () => {
    clearInterval(timer);
    cancelBtn.disabled = true;
    await cmdline(o.cancelCmd);
    if (!closeSheetFn.isCurrent()) return;
    uiToast('已取消下载');
    clearInterval(timer);
    closeSheet();
  } });
  // 必须「先取状态、再重绘」：refreshStatus 是异步的，不 await 就先重绘等于
  // 用旧状态又画一遍（下载完还显示未安装）。
  const closeBtn = h('button', { class: 'btn block pri', text: '关闭', style: 'margin-top:14px;display:none', onclick: async () => {
    clearInterval(timer);
    closeSheet();
    if (!o.refresh) return;
    if (window.refreshStatus) await window.refreshStatus();
    if (window.rerenderCurrent) window.rerenderCurrent();
  } });
  const closeSheetFn = openSheet(o.title, stageEl, subEl, bar, bytesEl, infoEl, logEl, cancelBtn, closeBtn);

  // 自动轮询进度：每 800ms 取一次状态，直到终态自动停。
  // waitStarted（内核/Geo 下载）＝轮询要等 runTask 收到后端的 started 回执才开始：
  // 后端启动下载有一小段固定开销，之前弹窗一开就轮询，正好读到上一次下载残留的
  // done/cancelled/error —— 界面「已取消 / 已完成 / 失败」乱闪，而真实任务还在后台跑。
  // attachStatus() 由 runTask 在 started / ALREADY_RUNNING 时调用。
  let started = !o.waitStarted;
  let startedAt = started ? Date.now() : 0;
  let polling = false;
  let sawRunning = false;   // 本弹窗是否已见过本次任务真的在跑（downloading/unpacking）
  const timer = setInterval(async () => {
    if (!closeSheetFn.isCurrent()) { clearInterval(timer); return; }
    if (!started || polling) return;
    polling = true;
    try {
    const r = await cmdline(o.statusCmd);
    if (!closeSheetFn.isCurrent()) { clearInterval(timer); return; }
    const j = parseJsonLoose(r && r.stdout);
    if (!j) return;
    const stage = j.stage || 'idle';
    // 终态防误报：启动后的宽限期（3.5s）内，没见到 downloading/unpacking 之前，
    // 遇到 done/uptodate/error/cancelled 一律当「还没启动完」处理——这是上一次
    // 下载残留终态 / 启动窗口竞态的兜底。过宽限期后照常显示，绝不把真实失败藏住。
    if (stage === 'downloading' || stage === 'unpacking') sawRunning = true;
    const residual = stage === 'done' || stage === 'uptodate' || stage === 'error' || stage === 'cancelled';
    if (residual && !sawRunning && Date.now() - startedAt < 3500) {
      stageEl.textContent = '正在启动下载…';
      return;
    }
    // idle 只出现在「状态文件刚被删、新任务还没写首帧」的毫秒级窗口，或任务从未真正
    // 拉起；没见到 running 证据前一律当启动中，别把「空闲」闪给用户。
    if (stage === 'idle' && !sawRunning) {
      stageEl.textContent = '正在启动下载…';
      return;
    }
    stageEl.textContent = stageText[stage] || stage;
    bytesEl.querySelector('.loaded').textContent = fmtMB(j.loaded) + (j.total ? ' / ' + fmtMB(j.total) : '');
    // Geo：total 未知但 percent 按文件数折算已知 → 显示确定进度；内核未知大小时 percent 为 0 → 不定条
    const unknownTotal = !j.total && stage === 'downloading' && !(j.percent > 0);
    bytesEl.querySelector('.pct').textContent = unknownTotal ? '···' : (j.percent || 0) + '%';
    bar.classList.toggle('indeterminate', unknownTotal);
    if (!unknownTotal && bar.firstElementChild) bar.firstElementChild.style.width = (j.percent || 0) + '%';
    // 镜像行：同时带上当前候选与百分比，避免旧逻辑只画名字、跨镜像回退时
    // 百分比归零但名字不变，看起来像「没用我选的镜像下载」。
    if (j.mirror && !residual) infoEl.replaceChildren(document.createTextNode(o.infoLabel), h('b', { text: String(j.mirror) }));
    if (j.err) {
      logEl.style.display = '';
      logEl.textContent = j.err;
    }
    if (stage === 'done') {
      bar.classList.remove('indeterminate');
      subEl.textContent = j.loaded ? '共 ' + fmtMB(j.loaded) : '';
      cancelBtn.style.display = 'none';
      closeBtn.style.display = '';
      clearInterval(timer);
      if (o.refresh) {
        if (window.refreshStatus) {
          if (o.refreshCore) await window.refreshStatus(false, false, null, true);
          else await window.refreshStatus();
        }
        if (!closeSheetFn.isCurrent()) return;
        if (o.refreshCore && window.refreshCoreManagement) window.refreshCoreManagement();
        else if (window.rerenderCurrent) window.rerenderCurrent();
      }
      uiToast(o.doneToast);
    } else if (stage === 'uptodate') {
      bar.classList.remove('indeterminate');
      cancelBtn.style.display = 'none';
      closeBtn.style.display = '';
      clearInterval(timer);
      uiToast(o.uptodateToast || '✅ 内核版本已是最新');
    } else if (stage === 'error' || stage === 'cancelled') {
      bar.classList.remove('indeterminate');
      cancelBtn.style.display = 'none';
      closeBtn.style.display = '';
      clearInterval(timer);
    } else if (stage === 'downloading') {
      subEl.textContent = '保持网络畅通…';
    }
    } catch (e) {
      console.warn('进度轮询失败', e);
    } finally { polling = false; }
  }, 800);
  return {
    close: () => { clearInterval(timer); closeSheetFn(); },
    // runTask 拿到 started / ALREADY_RUNNING 回执后接入轮询：置位后主循环
    // 下一拍（≤800ms）即开始取状态；期间新任务的首个 downloading 帧会置 sawRunning。
    attachStatus: () => {
      if (started) return;
      started = true;
      startedAt = Date.now();
      stageEl.textContent = '正在启动下载…';
    },
  };
}

export function renderCore(el) {
  mountedCoreViews.add(el);
  el.innerHTML = '';
  const st = state.status || {};
  const cur = st.core || 'liuran001';

  // 当前内核调用提示
  el.append(note('内核三选一：<b>liuran001/mihomo</b>（Smart 策略组 + eBPF 入站）、<b>jieluojun/mihomo</b>（liuran001 分支 + 钉钉直连参数支持）或 <b>MetaCubeX/mihomo 官方</b>。切换内核会自动重启运行中的服务。下载需要网络。'));

  // ---------- 下载加速镜像 ----------
  el.append(mirrorCard(el));

  const coreChoices = [{
    // jieluojun/mihomo：fork 自 liuran001/mihomo，加入钉钉直连参数支持（上游称 With-At 补丁），
    // 自动同步上游 Alpha 后构建，滚动发布在 Prerelease-Alpha（2026-10-15 起，早期为 with-at-latest；
    // 资产名含 commit 号与 -zero 后缀，全架构矩阵构建）
    key: 'jieluojun',
    name: 'jieluojun/mihomo 分支内核',
    desc: '在 liuran001/mihomo 分支基础上加入钉钉直连参数支持(写法与神秘模块一致)，持续合并上游',
    features: [['Smart 策略组', 'p'], ['eBPF 入站', 'p'], ['钉钉直连', 'o']],
    exists: st.jieluojun_exists, ver: st.jieluojun_ver,
    current: cur === 'jieluojun',
    downloads: [['下载 / 更新内核', 'jieluojun']],
  }, {
    key: 'liuran001',
    name: 'liuran001/mihomo 分支内核',
    desc: '在官方基础上加入 Smart 策略组（智能权重）与 eBPF 透明代理入站，持续合并上游。',
    features: [['Smart 策略组', 'p'], ['eBPF 入站', 'p']],
    exists: st.liuran001_exists, ver: st.liuran001_ver,
    current: cur === 'liuran001',
    downloads: [['下载 / 更新内核', 'liuran001']],
  }, {
    key: 'official',
    name: 'MetaCubeX 官方内核',
    desc: 'mihomo 官方发布，稳定可靠。不支持 Smart 策略组与 eBPF 入站。',
    features: [['官方维护', 'b']],
    exists: st.official_exists, ver: st.official_ver,
    current: cur === 'official',
    downloads: [['下载 / 更新内核', 'official']],
  }];
  el.append(coreCard(coreChoices.find(o => o.key === cur) || coreChoices[0]));

  // 原生系统文件选择器：WebView 的 file input 会调用系统文件管理器。
  // 通过执行桥的原始二进制上传接口暂存，避免把大内核转成 base64 后分成大量命令传输。
  let pendingImportWhich = '';
  const kernelFileInput = h('input', { type: 'file', accept: '.gz,.tgz,.zip,.tar,application/octet-stream', style: 'display:none' });
  el.append(kernelFileInput);
  function openKernelPicker(which) {
    if (busyFlag) return;
    pendingImportWhich = which;
    kernelFileInput.value = '';
    kernelFileInput.click();
  }
  kernelFileInput.addEventListener('change', async () => {
    const file = kernelFileInput.files && kernelFileInput.files[0];
    kernelFileInput.value = '';
    const which = pendingImportWhich;
    pendingImportWhich = '';
    if (!file || !which) return;
    if (!REMOTE) { uiToast('请在模块面板中使用系统文件选择器导入内核'); return; }
    if (!file.size || file.size > 128 * 1024 * 1024) {
      uiToast('文件为空或超过 128 MiB，无法导入'); return;
    }
    const id = (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '');
    const tempPath = `${WORKDIR}/run/kernel-import-${id}.upload`;
    busy(true);
    const showResult = openLogSheet(`正在从系统文件管理器读取 ${file.name}…`);
    try {
      const uploaded = await uploadKernelBinary(file, id);
      if (uploaded.errno !== 0) {
        await shell(`rm -f ${shq(tempPath)} ${shq(tempPath + '.part')}`);
        showResult(uploaded.stderr || '系统文件上传失败', false);
        return;
      }
      showResult(`文件已接收，正在校验并导入 ${file.name}…`);
      const result = await cmdline(`import-core ${shq(tempPath)} ${which}; _ki_rc=$?; rm -f ${shq(tempPath)}; exit $_ki_rc`);
      showResult((result.stdout || '(无输出)') + (result.stderr ? '\n' + result.stderr : ''), result.errno === 0);
      if (result.errno === 0 && el.isConnected) await refresh();
    } catch (err) {
      await shell(`rm -f ${shq(tempPath)} ${shq(tempPath + '.part')}`);
      showResult(`导入失败：${err}`, false);
    } finally { busy(false); }
  });

  // ---------- Geo 数据 ----------
  const geo = sectionCard(el);
  const geoBtn = h('button', { class: 'btn pri sm', text: '下载 / 更新 Geo 数据', dataset: { busy: '1', busytemp: '下载中…' }, onclick: () => runGeoDownload() });
  geo.append(
    h('div', { class: 'card-head' }, h('h3', { text: 'GEO' })),
    h('div', { style: 'font-size:13px;color:var(--text-2);line-height:1.55' },
      '预下载 geoip / geosite / mmdb',
      h('div', { style: 'font:inherit;color:inherit', text: '启动时不会自动下载，需要 Geo 时在此手动获取；文件保存在工作目录' })),
    h('div', { style: 'margin-top:10px' }, geoBtn));
  el.append(geo);

  // ---------- 本地面板下载 ----------
  // 与内核 / Geo 共用同一后台任务进度界面；URL 和安装路径均取当前配置。
  // 配置草稿尚未保存时不启动，确保后端执行的参数与面板显示一致。
  const panelDownload = sectionCard(el);
  const panelUrl = String(state.cfg['external-ui-url'] || '').trim();
  const panelDir = String(state.cfg['external-ui'] || 'ui').trim();
  const panelPath = panelDir.startsWith('/') ? panelDir : `${WORKDIR}/${panelDir || 'ui'}`;
  const panelInfo = h('div', { style: 'display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:8px;row-gap:4px;align-items:start;font-size:13px;color:var(--text-2);line-height:1.55' },
    h('span', { text: '下载地址：' }), h('span', { text: panelUrl || '未配置', style: 'min-width:0;overflow-wrap:anywhere' }),
    h('span', { text: '下载路径：' }), h('span', { text: panelPath, style: 'min-width:0;overflow-wrap:anywhere' }));
  panelDownload.append(
    h('div', { class: 'card-head' }, h('h3', { text: '本地面板' })),
    panelInfo);
  const panelBtn = h('button', { class: 'btn pri sm', text: '下载 / 更新本地面板', dataset: { busy: '1', busytemp: '下载中…' }, onclick: () => {
    if (state.dirty) { uiToast('配置有未保存的修改，请先保存后再下载本地面板'); return; }
    if (!panelUrl || !panelDir) { uiToast('请先在配置中设置 external-ui-url 和 external-ui'); return; }
    try { const u = new URL(panelUrl); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); }
    catch (_) { uiToast('external-ui-url 不是有效的 HTTP(S) 地址'); return; }
    return runTask(`download-panel ${shq(panelUrl)} ${shq(panelDir)}`, {
      title: '本地面板下载', statusCmd: 'download-panel-status', cancelCmd: 'download-panel-cancel',
      cancelText: '取消下载', infoLabel: '镜像：', doneToast: '✅ 本地面板下载完成',
      uptodateToast: '✅ 本地面板已是最新，无需下载', refresh: false, waitStarted: true,
      stages: { downloading: '正在下载本地面板…', unpacking: '正在解压并安装面板…', done: '✅ 本地面板已下载并安装', uptodate: '✅ 本地面板已是最新，无需下载' },
    });
  } });
  panelDownload.append(h('div', { style: 'margin-top:10px' }, panelBtn));
  el.append(panelDownload);

  async function refresh() { if (window.refreshStatus) await window.refreshStatus(); renderCore(el); }

  function coreCard(o) {
    const c = sectionCard(el);
    c.dataset.core = o.key;
    c.append(h('div', { class: 'card-head' }, h('h3', { text: '内核' }), badge('当前选择', 'g')));
    const selector = h('button', { type: 'button', class: 'opt', dataset: { coreSelect: '1', busy: '1' },
      disabled: busyFlag, 'aria-haspopup': 'dialog', style: 'width:100%;text-align:left;color:inherit;background:transparent;border:0;font:inherit;cursor:pointer',
      onclick: openCoreSelector },
      h('div', { class: 'li-main' }, h('div', { class: 'li-title', text: o.name }), h('div', { class: 'li-sub', text: '点击选择分支内核或官方内核' })),
      h('span', { style: 'width:14px;height:14px;color:var(--text-3);flex:none;display:inline-flex', html: CHEV_SVG }));
    c.append(h('div', { class: 'optlist' }, selector));
    c.append(h('div', { style: 'display:flex;gap:6px;margin-top:10px;flex-wrap:wrap' }, o.features.map(([t, cls]) => badge(t, cls))));
    c.append(h('div', { style: 'font-size:13px;color:var(--text-2);margin:10px 0 4px;line-height:1.6', html: o.desc }));
    c.append(h('div', { class: 'kv' }, h('span', { class: 'k', text: '状态' }), h('span', { class: 'v', text: o.exists ? '✅ 已安装' : '未安装' })));
    if (o.ver) c.append(h('div', { class: 'kv' }, h('span', { class: 'k', text: '版本' }), h('span', { class: 'v', text: o.ver })));

    const btnRow = h('div', { style: 'display:flex;gap:8px;margin-top:12px;flex-wrap:wrap' });
    o.downloads.forEach(([label, src]) => {
      btnRow.append(h('button', { class: 'btn pri sm', text: label, dataset: { busy: '1' }, onclick: () => runDownload(src) }));
    });
    btnRow.append(h('button', { class: 'btn sm', text: '本地导入', disabled: busyFlag,
      dataset: { busy: '1', localImport: o.key }, onclick: () => openKernelPicker(o.key) }));
    c.append(btnRow);
    return c;
  }

  function officialWarning(key) {
    if (key !== 'official') return '';
    const problems = [];
    if ((state.cfg['proxy-groups'] || []).some(g => g?.type === 'smart')) problems.push('配置含 Smart 策略组，官方内核不支持');
    if ((state.cfg.listeners || []).some(l => l?.type === 'ebpf')) problems.push('配置启用了 eBPF 入站，官方内核不支持');
    return problems.join('；');
  }

  function showCoreInstall(o) {
    const close = openSheet('安装 · ' + o.name,
      note('此内核尚未安装。请先下载或本地导入，完成后再选择切换；当前内核保持不变。'),
      h('div', { class: 'btn-grid keep2', style: 'display:flex;gap:12px' },
        h('button', { class: 'btn pri', text: '下载 / 更新内核', onclick: () => { close(); runDownload(o.key); } }),
        h('button', { class: 'btn', text: '本地导入', dataset: { localImport: o.key }, onclick: () => { close(); openKernelPicker(o.key); } })));
    setSheetFooter(h('button', { class: 'btn', text: '取消', onclick: close }));
  }

  function openCoreSelector() {
    if (busyFlag) return;
    // The selector can stay mounted while a background download finishes. Its
    // original coreChoices snapshot would then keep showing the old install
    // flags (for example, “未安装” immediately after installation). Read the
    // latest status each time the picker opens, while retaining the names and
    // download metadata from this render.
    const latestStatus = state.status || {};
    const latestChoices = coreChoices.map(o => {
      const existsKey = `${o.key}_exists`;
      const versionKey = `${o.key}_ver`;
      return {
        ...o,
        exists: latestStatus[existsKey] === true || Number(latestStatus[existsKey]) === 1,
        ver: latestStatus[versionKey] || '',
      };
    });
    let picked = cur, submitting = false;
    const list = h('div', { class: 'optlist' });
    const hint = h('div', { class: 'note', style: 'margin:12px 0 0;white-space:pre-wrap', role: 'status' });
    const apply = h('button', { class: 'btn pri', text: '确定' });
    const customUrl = h('input', { type: 'url', placeholder: 'https://…/mihomo-android-arm64-v8-alpha-smart-xxx.gz', style: 'width:100%', autocomplete: 'url' });
    const close = openSheet('选择内核', list, hint);
    const renderOptions = () => {
      list.replaceChildren();
      latestChoices.forEach(o => {
        const row = h('button', { type: 'button', class: `opt ${o.key === picked ? 'on' : ''}`, dataset: { coreChoice: o.key },
          style: 'width:100%;text-align:left;color:inherit;background:transparent;border:0;font:inherit', 'aria-pressed': String(o.key === picked),
          disabled: submitting, onclick: () => { if (submitting) return; picked = o.key; renderOptions(); } },
          h('span', { class: 'radio' }), h('div', { class: 'li-main' },
            h('div', { class: 'li-title', text: o.name }),
            h('div', { class: 'li-sub', text: `${o.key === cur ? '当前选择 · ' : ''}${o.exists ? '已安装' : '未安装'}${o.ver ? ' · ' + o.ver : ''}` })));
        list.append(row);
      });
      const customRow = h('button', { type: 'button', class: `opt ${picked === 'custom' ? 'on' : ''}`, dataset: { coreChoice: 'custom' },
        style: 'width:100%;text-align:left;color:inherit;background:transparent;border:0;font:inherit',
        disabled: submitting, onclick: () => { if (!submitting) { picked = 'custom'; renderOptions(); } } },
        h('span', { class: 'radio' }), h('div', { class: 'li-main' },
          h('div', { class: 'li-title', text: '自定义内核' }), h('div', { class: 'li-sub', text: '输入内核下载链接并安装' })));
      list.append(customRow);
      if (picked === 'custom') {
        apply.textContent = '下载自定义内核';
        hint.textContent = '下载并安装到当前内核类型。';
        list.append(h('div', { style: 'padding:0 12px 12px' }, customUrl));
        return;
      }
      const o = latestChoices.find(x => x.key === picked);
      apply.textContent = !o.exists ? '下载安装' : picked === cur ? '确定' : '确认切换';
      hint.textContent = !o.exists ? '此内核尚未安装，请先下载或本地导入。' : picked === cur ? '当前已选择此内核，不会重复重启。' :
        ((state.status || {}).running ? '确认后切换实际使用的内核，并重启运行中的服务。' : '确认后切换内核选择，不启动当前已停止的服务。');
      const warning = officialWarning(picked);
      if (warning) hint.textContent += '\n注意：' + warning + '。';
    };
    apply.onclick = async () => {
      if (submitting || busyFlag || !close.isCurrent()) return;
      if (picked === 'custom') {
        const url = customUrl.value.trim();
        try { const parsed = new URL(url); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); }
        catch (_) { ntoast('请输入有效的 http(s) 下载链接'); customUrl.focus(); return; }
        close();
        runDownload(shq(url) + ' ' + cur);
        return;
      }
      const o = latestChoices.find(x => x.key === picked);
      if (picked === cur && o.exists) { close(); return; }
      if (!o.exists) { close(); showCoreInstall(o); return; }
      submitting = true;
      close();
      // The card is never updated optimistically: refresh from actual status on
      // both success and failure so a rejected switch cannot display a fake choice.
      await runLong(`setcore ${o.key}`);
      if (el.isConnected) await refresh();
    };
    renderOptions();
    setSheetFooter(h('button', { class: 'btn', text: '取消', onclick: close }), apply);
  }

}

if (typeof window !== 'undefined') {
  window.refreshCoreManagement = () => {
    for (const el of mountedCoreViews) {
      if (!el.isConnected) mountedCoreViews.delete(el);
      else renderCore(el);
    }
  };
}

function shq(s) { return "'" + s.replace(/'/g, "'\\''") + "'"; }

// 执行长耗时命令并以弹窗展示输出
async function runLong(args) {
  busy(true);
  const out = openLogSheet('执行中…');
  try {
    const r = await cmdline(args);
    out((r.stdout || '(无输出)') + (r.stderr ? '\n' + r.stderr : ''), r.errno === 0);
  } catch (e) {
    out('执行失败: ' + e, false);
  }
  busy(false);
  if (window.refreshStatus) window.refreshStatus();
}

function openLogSheet(title) {
  const box = h('pre', { class: 'logbox', style: 'max-height:50dvh', text: title });
  const close = openSheet('执行结果', box,
    h('button', { class: 'btn block pri', text: '关闭', style: 'margin-top:12px', onclick: () => close() }));
  return (text) => { box.textContent = text; };
}
