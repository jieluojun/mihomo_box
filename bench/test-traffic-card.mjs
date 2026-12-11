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
  ok(/if \(netNextAt && Date\.now\(\) < netNextAt\) return;/.test(src),
    'tick 应按 netNextAt 跳过，而不是按 netFails 永久退出');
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

// ---------- 汇总 ----------
if (fails.length) {
  console.log(`traffic-card regression: FAIL (${pass} passed, ${fails.length} failed)`);
  for (const f of fails) console.log('  FAIL -', f);
  process.exit(1);
}
console.log(`traffic-card regression: PASS (${pass} checks)`);
