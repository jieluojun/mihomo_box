#!/usr/bin/env node
// ============================================================
// 主页「实时流量」卡回归
// ------------------------------------------------------------
// 真机截图反馈：这张卡一直是「0B/s 0B/s」，累计/下载都是 0 B，右边的
// 心电图（sparkline）完全不出现。分三层查，根因各不同：
//
//   ① 后端 scripts/mihomo.sh net-speed 一块网卡都没读到 → rx_total 恒 0。
//      IFS 被上游改成换行时 `for tok in $line` 不按空格切词（解析全丢），
//      /proc/net/dev 被 Android 应用 namespace 遮蔽时循环一次都不进。
//      —— 这两条由 bench/test-dashboard-cards.sh 的「真机环境」组覆盖。
//   ② 轮询一旦连续失败 3 次就永久 return，靠整页重绘才恢复。
//      真机上只要开头三次赶上执行桥忙（刚开面板 / 内核重启中），心电图就
//      **再也不出现**，用户只能切页或下拉侥幸恢复。
//   ③ 一次基线都没拿到时，界面照样写「0 B/s」。用户无从区分「真的没流量」
//      和「根本没采到」—— 这是最误导的一层，且看起来像功能正常。
//
// 本测试不依赖 jsdom：把 paintTrafficCard 与退避逻辑按源码抽出求值，
// 用最小假 DOM 驱动，逐一确认三种状态下的呈现，以及失败后能自己爬起来。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(ROOT, 'webroot/ui/js/app.js'), 'utf8');

let pass = 0;
const fails = [];
const ok = (cond, name) => { if (cond) pass++; else fails.push(name); };
ok(src.includes("marqueeText(info ? formatEgressDetail(info) : '正在获取…'") && src.includes('function formatEgressDetail(info)') && src.includes("filter(Boolean).join(' ');"), '出口IP卡片按地区、运营商、IP顺序展示并使用空格分隔且明确加载态');
ok(src.includes("loadState('dashboard-egress-hide-ip', false)") && src.includes("saveState('dashboard-egress-hide-ip', egressHideIp)") && src.includes("replace(/[0-9a-f]/gi, '*')") && src.includes('function syncEgressHideButton()') && src.includes("button.dataset.hiddenIp = egressHideIp ? 'true' : 'false'") && src.includes("egressHideIp\n    ? '<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\">") && src.includes('el.insertBefore(hero, preservedModeCard);') && src.includes('el.insertBefore(exitIpCard, preservedModeCard);') && src.includes('el.insertBefore(trafficCard, preservedModeCard);') && src.includes('syncEgressHideButton();') && src.includes("class: 'egress-action egress-hide-ip'") && src.includes("class: 'egress-action rf'"), '出口IP隐藏状态使用面板持久化并以星号遮蔽IP');

// 按花括号配对抽出函数体（源码里函数之间没有同名定义）
function pickFn(name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return null;
  let depth = 0;
  const open = src.indexOf('{', i);
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(i, k + 1); }
  }
  return null;
}

// ---------- 最小假 DOM：只提供本函数用到的接口 ----------
function mkEl(text) {
  const el = {
    textContent: text,
    nextSibling: { nodeType: 3, nodeValue: 'B/s' },
    isConnected: true,
    _children: [],
    classList: { contains: () => false, add() {}, remove() {} },
    querySelector() { return null; },
    _attrs: {},
    setAttribute(k, v) { el._attrs[k] = v; },
    getAttribute(k) { return el._attrs[k]; },
    append(...c) { el._children.push(...c); return el; },
  };
  return el;
}

// 拼一个「有 svg、可查 spark 路径」的 refs
function mkRefs() {
  const sparkLine = mkEl('');
  const sparkArea = mkEl('');
  const svg = {
    querySelector(sel) {
      if (sel === '.spark-line') return sparkLine;
      if (sel === '.spark-area') return sparkArea;
      return null;
    },
  };
  return {
    dnEl: mkEl('0.00'), upEl: mkEl('0.0'),
    tagTotal: mkEl('累计 —'), tagDown: mkEl('下载 —'), tagConns: mkEl('连接 —'),
    svg, _spark: { line: sparkLine, area: sparkArea },
  };
}

// ---------- 抽出被测函数 ----------
const paintSrc = pickFn('paintTrafficCard');
ok(!!paintSrc, '应能从 app.js 抽出 paintTrafficCard');

const fmtBpsSrc = pickFn('fmtBps');
const fmtBytesSrc = pickFn('fmtBytes');
ok(!!fmtBpsSrc, '应能抽出 fmtBps');
ok(!!fmtBytesSrc, '应能抽出 fmtBytes');

// 用 new Function 造一个可调用的 paintTrafficCard：
// 必须显式补上所有自由变量（lastNet / netEverReady / netSamples），
// 否则 ReferenceError —— 这也是本文件「自由变量清单」的活文档。
// ⚠ new Function 的函数体里，paintTrafficCard 引用的 lastNet / netEverReady /
// netSamples 是**自由变量**，不会从 ctx 自动可见（踩过：直接传 ctx 报
// ReferenceError）。必须在函数体顶部把它们用解构显式声明成局部变量。
const build = new Function('ctx', `
  const { lastNet, netEverReady, netSamples } = ctx;
  ${fmtBpsSrc}
  ${fmtBytesSrc}
  ${paintSrc}
  return paintTrafficCard;
`);

function call(refs, { lastNet, netEverReady, netSamples }) {
  const fn = build({ lastNet, netEverReady, netSamples });
  return fn({ ...refs });
}

// ---------- ① 一次基线都没拿到 → 显示「—」，不显示 0 ----------
{
  const r = mkRefs();
  call(r, { lastNet: null, netEverReady: false, netSamples: [] });
  ok(r.dnEl.textContent === '—', '无数据时下载应显示「—」而不是 0（真机截图里写的是 0B/s）');
  ok(r.upEl.textContent === '—', '无数据时上传应显示「—」');
  ok(r.dnEl.nextSibling.nodeValue === '', '占位时单位应清空（否则显示「— B/s」）');
  ok(r.upEl.nextSibling.nodeValue === '', '上传占位时单位应清空');
  ok(!r._spark.line.getAttribute('d'), '无数据时不应画 sparkline');
}

// ---------- ② 有 ready 但速率恰为 0（真没流量）→ 显示 0，这是真实读数 ----------
{
  const r = mkRefs();
  call(r, {
    lastNet: { rx_bps: 0, tx_bps: 0, rx_total: 1024, tx_total: 2048, conns: 7, at: Date.now() },
    netEverReady: true, netSamples: [0, 0],
  });
  ok(r.dnEl.textContent === '0', '拿到基线且速率为 0 时应显示真实的 0（不是「—」）');
  ok(r.dnEl.nextSibling.nodeValue === 'B/s', '有读数时单位应为 B/s');
  // fmtBytes 在 <1 MB 时用整数 KB（toFixed(0)），所以是「3 KB」不是「3.0 KB」
  ok(r.tagTotal.textContent === '累计 3 KB', `累计应把 rx+tx 相加（实际：${r.tagTotal.textContent}）`);
  ok(r.tagDown.textContent === '下载 1 KB', `下载应只算 rx（实际：${r.tagDown.textContent}）`);
  ok(r.tagConns.textContent === '连接 7', '连接数应用控制器给的数目');
}

// ---------- ③ 量级切换：数字与单位是两个文本节点 ----------
{
  const r = mkRefs();
  call(r, {
    lastNet: { rx_bps: 1.5 * 1024 * 1024, tx_bps: 2 * 1024, rx_total: 0, tx_total: 0, conns: null, at: Date.now() },
    netEverReady: true, netSamples: [1600000, 1500000],
  });
  ok(r.dnEl.textContent === '1.50' && r.dnEl.nextSibling.nodeValue === 'MB/s',
    `MB/s 量级应切成 1.50 + MB/s（实际：${r.dnEl.textContent}${r.dnEl.nextSibling.nodeValue}）`);
  ok(r.upEl.textContent === '2.0' && r.upEl.nextSibling.nodeValue === 'KB/s',
    `KB/s 量级应切成 2.0 + KB/s（实际：${r.upEl.textContent}${r.upEl.nextSibling.nodeValue}）`);
  ok(r.tagConns.textContent === '连接 —', '连接数未知时应显示「—」而不是 0');
}

// ---------- ④ sparkline：>=2 个采样点才画，且不能画出假波形 ----------
{
  const r = mkRefs();
  call(r, {
    lastNet: { rx_bps: 100, tx_bps: 50, rx_total: 1, tx_total: 1, conns: 1, at: Date.now() },
    netEverReady: true, netSamples: [100],
  });
  ok(!r._spark.line.getAttribute('d'), '只有 1 个采样点时不应画线（不足 2 点无法成线）');

  const r2 = mkRefs();
  call(r2, {
    lastNet: { rx_bps: 100, tx_bps: 50, rx_total: 1, tx_total: 1, conns: 1, at: Date.now() },
    netEverReady: true, netSamples: [100, 300, 200],
  });
  ok(!!r2._spark.line.getAttribute('d'), '3 个采样点应画出折线（真机上心电图不出现的第二个原因）');
  ok(/^M[\d.]+,[\d.]+( L[\d.]+,[\d.]+)+$/.test(r2._spark.line.getAttribute('d') || ''),
    `折线应是 M/L 序列（实际：${r2._spark.line.getAttribute('d')}）`);
  ok((r2._spark.area.getAttribute('d') || '').endsWith('Z'), '面积路径应闭合');
}

// ---------- ⑤ 失败退避：源码层面钉死「不会永久停摆」 ----------
// 早先的写法是 tick 里 `if (netFails >= 3) return;`，一旦触发就再也不采样。
{
  ok(!/if \(netFails >= 3\) return;/.test(src),
    '轮询不应有「失败 3 次永久 return」——真机上会让心电图再也不出现');
  ok(/netNextAt/.test(src), '应存在退避到期时刻 netNextAt');
  ok(/NET_BACKOFF_MS/.test(src), '应有退避时长函数');
  const m = src.match(/const NET_BACKOFF_MS = \(\) => Math\.min\((\d+)/);
  ok(!!m, 'NET_BACKOFF_MS 应有一个明确的封顶值');
  ok(m && Number(m[1]) >= 8000 && Number(m[1]) <= 60000,
    `退避封顶应在 8~60 秒之间（实际：${m && m[1]}）——太短会一直打执行桥，太长恢复慢`);
  ok(/netFails = 0; netNextAt = 0;/.test(src), '成功后应清空退避，立刻回到常态频率');
  ok(/if \(!sampled && \(!netNextAt \|\| Date\.now\(\) >= netNextAt\)\) await fetchNetSpeedOnce\(\);/.test(src),
    'shell 兜底应按 netNextAt 退避，但不能阻断 /connections 主采样');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'webroot/ui/js/mihomo-api.js'), 'utf8');
  ok(apiSrc.includes('new ReconnectingWebSocket(url.toString())')
    && apiSrc.includes('socket.onconnecting = () => onState(false)')
    && apiSrc.includes('socket.onmessage = event =>'), '实时流量连接使用 Zashboard 同款 ReconnectingWebSocket 生命周期');
  ok(!src.includes('lastTrafficPushAt') && !src.includes('TRAFFIC_STREAM_STALE_MS')
    && !src.includes('netResumeHandler'), '不保留上次“推送超时检测 + 前台强制补采”修复路径');
  const html = fs.readFileSync(path.join(ROOT, 'webroot/ui/index.html'), 'utf8');
  ok(html.indexOf('js/vendor/reconnecting-websocket.js') >= 0
    && html.indexOf('js/vendor/reconnecting-websocket.js') < html.lastIndexOf('<script type="module" src="js/app.js'), '先加载 ReconnectingWebSocket UMD，再启动 app 模块');
}

// ---------- ⑥ 采样序列在切页 / 重启后要有重置口 ----------
{
  ok(/netEverReady = true/.test(src), '拿到 ready=1 时应置 netEverReady');
  // 该变量必须参与 paint 判定，否则「—」占位与真实 0 就分不开
  ok(/if \(!n \|\| !netEverReady\)/.test(src),
    'paintTrafficCard 应把「没拿到过基线」与「读数就是 0」分开处理');
}

// ---------- ⑦ 基线回传：前端必须把上一次采样带给脚本 ----------
// 这是真机「永远 —」的根因修复：服务端的 run/net.sample 落不了盘时，状态必须
// 由调用方持有。ms 必须是**脚本自己吐出来的设备时钟**（/proc/uptime 毫秒），
// 不能用 Date.now() —— 两者差几个数量级，会被脚本判成未来时间而丢弃。
{
  ok(/netBaseline/.test(src), '应有 netBaseline 保存上一次采样');
  ok(/cmdline\('net-speed' \+ base/.test(src), '应把基线拼进 net-speed 参数');
  ok(/const devMs = Number\(j\.ms\);/.test(src), '应读脚本吐出的设备时钟 j.ms');
  ok(!/ms:\s*Date\.now\(\)/.test(src),
    '基线 ms 不能用 Date.now()（与 /proc/uptime 不同量级，会被脚本判成未来时间）');
  ok(/s\.ms > 0 && Date\.now\(\) - s\.at < 15000/.test(src),
    '超过 15s 的旧基线应弃用（dt 太大，速率会被严重摊薄）');
}

// ---------- ⑧ 脚本侧的 ms 契约 ----------
{
  const sh = fs.readFileSync(path.join(ROOT, 'scripts/mihomo.sh'), 'utf8');
  ok(/"dt_ms":%s,"ms":%s/.test(sh), 'net-speed 的 JSON 应含 ms 字段');
  ok(/ns_read\(\)/.test(sh), '应把采样读取包成可重入的 ns_read（自采需要读两次）');
  ok(/sleep 0\.25/.test(sh), '自采兜底应 sleep 0.25s');
  ok(/case "\$1\$2\$3" in[\s\S]{0,80}\[!0-9\]\*\)/.test(sh),
    'CLI 基线参数含非数字时应拒绝');
  ok(/_ns_pms" -le "\$_ns_ms"/.test(sh), '未来时间戳应被拒绝（否则 dt 为负）');
}

// ---------- ⑨ 主数据源走控制器 /connections ----------
// 真机上「连接 N」一直正常刷新，而 net-speed 恒 0 —— 同一份 /connections，
// 差别只在后者要走 shell 桥 + 落盘文件。既然控制器这条路在设备上确定可用，
// 就让它当主数据源（内核自己的累计字节，比网卡层差分更贴近「实时流量」）。
{
  ok(/async function fetchNetSpeedFromController/.test(src),
    '应有控制器路径 fetchNetSpeedFromController');
  ok(/downloadTotal/.test(src) && /uploadTotal/.test(src),
    '应读 /connections 的 downloadTotal / uploadTotal');
  ok(/await fetchNetSpeedFromController\(\)/.test(src),
    'fetchNetSpeedOnce 应首选控制器（纯 HTTP，不依赖落盘）');
  ok(/兜底：设备侧 \/proc 采样/.test(src),
    '控制器失败时应保留 shell 采样兜底');
  // 内核重启会把计数清零，差值变负必须按 0 处理，不能显示负速率
  ok(/drx < 0 \? 0 : Math\.round\(drx \/ dt\)/.test(src),
    '计数回退（内核重启）时速率应按 0 处理');
  // dt 太小会把速率放成噪音
  ok(/dt >= 0\.4/.test(src), '采样间隔过短（<400ms）应沿用上次读数，不放大成噪音');
  // The successful response used for the connection count also updates all traffic fields.
  ok(src.includes('const d = await getConnections();')
    && src.includes('const j = sampleNetFromConnections(d);')
    && src.includes('if (j) {\n          // While /traffic is actively delivering samples')
    && src.includes('j.rx_bps = lastNet.rx_bps;')
    && src.includes('if (!sampled && (!netNextAt || Date.now() >= netNextAt)) await fetchNetSpeedOnce();'),
    '连接数成功刷新时必须同步累计量，且近期 WebSocket 速率不能被轮询覆盖');
  ok(/const TRAFFIC_PAINT_MIN_MS = 500;/.test(src)
    && /scheduleTrafficCardPaint\(\)/.test(src), '实时流量卡绘制频率应限制为每 500ms 至多一次');
  ok(/Number\.isFinite\(downTotal\).*lastNet\?\.rx_total/.test(src)
    && /Number\.isFinite\(upTotal\).*lastNet\?\.tx_total/.test(src),
    'WebSocket 未提供累计值时应保留 /connections 数值，不能写回 0');
  // 连接数顺手带回，不再为它单独多打一次 /connections
  ok(/connsNow/.test(src), '控制器路径应顺手带回连接数（省一次请求）');
}

// ---------- ⑩ 国内 / 国外出口信息卡 ----------
{
  ok(/https:\/\/myip\.ipip\.net\/json/.test(src) && /https:\/\/api\.ip\.sb\/geoip/.test(src),
    '国内出口使用 IPIP、国外出口使用 Zashboard 同款 ip.sb 浏览器直连检测');
  ok(/Promise\.all\(\[/.test(src), '国内与国外出口应并行检测');
  ok(/makeRow\('domestic', '国内出口'\)/.test(src) && /makeRow\('foreign', '国外出口'\)/.test(src),
    '卡片应按指定布局显示国内出口与国外出口');
  ok(!/text: '运营商'/.test(src), '卡片应去掉「运营商」字段标签，只显示运营商名称');
  ok(/rf\.classList\.add\('spin'\)/.test(src) && /rf\.disabled = false; rf\.classList\.remove\('spin'\)/.test(src),
    '刷新请求期间应启动旋转并在结束时清除状态');
  ok(/const ok = await refreshDashboardEgress\(true\)/.test(src)
    && /lastEgress\?\.\[key\]\?\.error/.test(src)
    && /uiLog\('warn', '出口 IP 查询失败'/.test(src),
    '手动刷新强制查询出口并在失败时记录国内/国外接口错误原因');
  ok(/async function fetchEgressJsonViaDevice\(url, timeoutMs\)/.test(src)
    && /if \(state\.status && !Number\(state\.status\.running\)\) return fetchEgressJsonViaDevice\(url, timeoutMs\)/.test(src),
    '内核停止时出口查询走设备 shell 网络，避开 WebView 残留的 TUN 路由');
  ok(/function paintDashboardEgress\(pair\)/.test(src), '异步结果应刷新当前国内/国外两行');
  ok(src.includes('readOne(\'domestic\'') && src.includes('readOne(\'foreign\'')
    && src.includes('if (onResult) onResult(key, result)')
    && src.includes('lastEgress = { ...(lastEgress || {}), [key]: result }'),
    '国内/国外出口各自返回后立即更新，不等待较慢的另一个接口');
  ok(src.includes('const cachedPair = lastEgress;')
    && src.includes('Keep the last successful values visible during refresh')
    && src.includes('if (!info) continue;'),
    '出口刷新使用旧值占位并保留尚未返回的另一行，避免页面切换时两行一起空等');
  const proxySrc = fs.readFileSync(path.join(ROOT, 'webroot/ui/js/page-proxies.js'), 'utf8');
  ok(/mihomo-proxy-node-changed/.test(proxySrc), '节点切换成功后才发出口刷新事件');
  ok(proxySrc.includes('const isGroup = Array.isArray(apiProxy?.all) || Array.isArray(runtime.all)')
    && proxySrc.includes('nowLeafName(name, runtimeMap, pIndex)')
    && proxySrc.includes('providerServerAddresses.get(resolvedName)'),
    '启用节点 IP 时代理组节点显示当前 now 链末端叶子节点的服务器地址');
  ok(proxySrc.includes('if (proxyPrefs.showNodeIP) refreshNodeServerAddressDisplay(page)'),
    '代理组切换后原位刷新最终出站 IP');

  const sh = fs.readFileSync(path.join(ROOT, 'scripts/mihomo.sh'), 'utf8');
  ok(/fetch_one_stdout 'https:\/\/api\.ipify\.org' > "\$_ei_d\/ipify"/.test(sh),
    '设备侧 egress-ip 兼容分支保留 ipify 竞速');
  ok(/_ei_tick_ms/.test(sh), '等待节拍应探测 sleep 是否支持小数');
  ok(/-ge 2000/.test(sh), 'ip-api 的独占窗口约 2 秒，超了就接受纯 IP 结果');
}

// ---------- ⑪ 控制器速率算法：真跑一遍，不只 grep 源码 ----------
// 上面 ⑨ 只确认「接线在」，这里把函数抽出来喂真实读数序列，验证：
// 首帧 ready=0（缺基线不冒充速度）、第二次给出正确速率、间隔过短不放大噪音、
// 内核重启（计数清零）不显示负速率。
{
  // pickFn 从 `function name(` 开始截，会丢掉前面的 `async ` —— 这里补回来，
  // 否则函数体里的 await 会让 new Function 直接 SyntaxError。
  const rawFn = pickFn('fetchNetSpeedFromController');
  const sampleSrc = pickFn('sampleNetFromConnections');
  const fnSrc = rawFn ? ('async ' + rawFn).replace(/^async async /, 'async ') : null;
  ok(!!rawFn && !!sampleSrc, '应能抽出 fetchNetSpeedFromController 与共享累计计数采样器');
  if (fnSrc) {
    // 造一个可控的 /connections 读数序列
    let seq = [];
    let idx = 0;
    // ⚠ connBase 在被测函数里是**被重新赋值的模块级 let**（不是只读引用），
    // 所以不能用 const 解构接进来（Assignment to constant variable）。
    // 用一个共享 holder 模拟模块级变量：函数体读写 holder.v。
    // holder.v 必须在多次调用间存活（它就是模块级 connBase 的替身），
    // 所以 build 只做一次，函数体每次都从 holder 读、写回 holder。
    const holder = { v: null };
    // Date.now 也要打桩：真实间隔是 0ms，会被「dt<400ms 沿用上次读数」拦住。
    // 用可控时钟把两次采样拉开 1 秒，才能验证速率算式本身。
    const clock = { now: 1000000 };
    const build = new Function('ctx', `
      const { DEMO, getConnections, holder, lastNet, Date } = ctx;
      let connBase = holder.v;
      ${sampleSrc}
      ${fnSrc}
      const wrapped = async () => {
        const r = await fetchNetSpeedFromController();
        holder.v = connBase;
        return r;
      };
      return wrapped;
    `);
    const run = (d) => {
      seq.push(d);
      idx = seq.length - 1;
      const ctx = {
        DEMO: false, getConnections: async () => seq[idx], lastNet: null, holder,
        Date: { now: () => clock.now },
      };
      return build(ctx)();
    };

    // 首帧：没有基线 → ready=0，但累计值要如实给出（界面据此显示「累计 x」）
    const r1 = await run({ downloadTotal: 1000, uploadTotal: 200, connections: [] });
    ok(r1 && r1.ready === 0, '首帧应 ready=0（没有基线就不冒充速度）');
    ok(r1 && r1.rx_total === 1000 && r1.tx_total === 200, '首帧应如实给出累计字节');
    ok(r1 && r1.conns === 0, '首帧应带回连接数');

    // 间隔够长：给出非负速率
    clock.now += 1000;    // 推进 1 秒
    const r2 = await run({ downloadTotal: 5000, uploadTotal: 1200, connections: [1, 2] });
    ok(r2 && r2.ready === 1, '有基线后应 ready=1');
    ok(r2 && r2.rx_bps > 0, `下载速率应大于 0（实际：${r2 && r2.rx_bps}）`);
    ok(r2 && r2.tx_bps > 0, `上传速率应大于 0（实际：${r2 && r2.tx_bps}）`);
    ok(r2 && r2.conns === 2, '连接数取 connections 的长度');

    // 内核重启：累计计数清零（比上一次小）。必须按 0 处理，不能算出负速率。
    clock.now += 1000;
    const r3 = await run({ downloadTotal: 10, uploadTotal: 5, connections: [] });
    ok(r3 && r3.ready === 1, '计数清零后仍应 ready=1（有基线）');
    ok(r3 && r3.rx_bps === 0 && r3.tx_bps === 0,
      `计数回退时必须给 0 而不是负速率（实际 rx=${r3 && r3.rx_bps} tx=${r3 && r3.tx_bps}）`);

    // 间隔过短：沿用上次读数，不把抖动放大成噪音
    clock.now += 100;   // 只过 100ms
    const r4 = await run({ downloadTotal: 900000, uploadTotal: 900000, connections: [] });
    ok(r4 && r4.rx_bps === 0, `间隔 <400ms 时应沿用上次读数、不放大噪音（实际：${r4 && r4.rx_bps}）`);
  }
}

// ---------- 汇总 ----------
if (fails.length) {
  console.log(`traffic-card regression: FAIL (${pass} passed, ${fails.length} failed)`);
  for (const f of fails) console.log('  FAIL -', f);
  process.exit(1);
}
console.log(`traffic-card regression: PASS (${pass} checks)`);
