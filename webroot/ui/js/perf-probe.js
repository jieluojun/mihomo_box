// 临时诊断：切入代理页时记录帧间隔与长任务，写进「界面日志」（可在日志页复制）。
// 不依赖 DevTools，真机上直接可用。定位完成后整文件删除，并去掉 app.js 里的调用。
import { uiLog } from './core.js';

const WINDOW_MS = 1500;
const longTasks = [];          // { start, dur }，start 为 performance.now() 时间轴
let observing = false;
const loafs = [];              // long-animation-frame：慢帧的阶段拆分（脚本 / 样式布局 / 渲染）
let switchNo = 0;
let active = null;   // 当前探针窗口：{ t0, marks }，窗口外的计时直接丢弃

function observeLongTasks() {
  if (observing || typeof PerformanceObserver === 'undefined') return;
  observing = true;
  try {
    const lo = new PerformanceObserver(list => {
      for (const e of list.getEntries()) loafs.push(e);
      if (loafs.length > 200) loafs.splice(0, 100);
    });
    lo.observe({ type: 'long-animation-frame', buffered: false });
  } catch (_) { /* 不支持 LoAF：只剩长任务和帧间隔 */ }
  try {
    const po = new PerformanceObserver(list => {
      for (const e of list.getEntries()) longTasks.push({ start: e.startTime, dur: e.duration });
      if (longTasks.length > 300) longTasks.splice(0, 100);
    });
    po.observe({ type: 'longtask', buffered: false });
  } catch (_) { /* 旧内核不支持 longtask：只剩帧间隔 */ }
}

// 在 showPage 里、切换显隐之前调用。返回 { addNote(k, v) } 供调用方补充数据。
export function startProxySwitchProbe(wasMounted, pageId = 'page-proxies') {
  observeLongTasks();
  const no = ++switchNo;
  const t0 = performance.now();
  const notes = {};
  const marks = [];
  active = { t0, marks };
  const frames = [];
  let last = t0;
  const tick = (t) => {
    frames.push(t - last);
    last = t;
    if (t - t0 < WINDOW_MS) requestAnimationFrame(tick);
    else finish();
  };
  const finish = () => {
    active = null;
    const gaps = frames.slice(1).map(f => Math.round(f));
    // 慢帧阶段：startTime 相对切换点；脚本合计、样式布局开始、渲染开始（都相对该帧起点）
    const slowFrames = loafs
      .filter(e => e.startTime >= t0 && e.startTime <= t0 + WINDOW_MS)
      .map(e => {
        const scripts = (e.scripts || []).reduce((a, sc) => a + sc.duration, 0);
        const top = (e.scripts || []).slice(0, 2).map(sc => `${sc.invoker || sc.invokerType || '?'}${sc.sourceFunctionName ? '/' + sc.sourceFunctionName : ''}`).join(',');
        const slAt = e.styleAndLayoutStart ? Math.round(e.styleAndLayoutStart - e.startTime) : '?';
        const rdAt = e.renderStart ? Math.round(e.renderStart - e.startTime) : '?';
        return `@${Math.round(e.startTime - t0)}ms 持续${Math.round(e.duration)}ms 脚本${Math.round(scripts)}ms 样式布局@${slAt}ms 渲染@${rdAt}ms${top ? ' 脚本来源:' + top : ''}`;
      });
    const lts = longTasks
      .filter(x => x.start >= t0 && x.start <= t0 + WINDOW_MS)
      .map(x => `@${Math.round(x.start - t0)}ms 持续${Math.round(x.dur)}ms`);
    uiLog('warn', `性能探针 第${no}次切入 ${pageId}`, {
      双列: readTwoColumn(),
      切入前已挂载: !!wasMounted,
      最大帧间隔_ms: gaps.length ? Math.max(...gaps) : 'n/a',
      超过34ms的帧数: gaps.filter(g => g > 34).length,
      长任务: lts.length ? lts.join('；') : '无',
      ...notes,
      计时: marks.length ? marks.join('；') : '无',
      慢帧阶段: slowFrames.length ? slowFrames.join('；') : '无',
    });
  };
  requestAnimationFrame(tick);
  return {
    addNote(key, value) { notes[key] = value; },
  };
}

// 与 page-proxies.js 的 proxy-prefs 同源（mihomo-state: 前缀），只读，失败记为未知
function readTwoColumn() {
  try { return !!JSON.parse(localStorage.getItem('mihomo-state:proxy-prefs') || '{}').twoColumn; }
  catch (_) { return '未知'; }
}

function record(label, s, e) {
  if (!active) return;
  const rel = s - active.t0;
  if (rel < 0 || rel > WINDOW_MS) return;
  active.marks.push(`${label} @${Math.round(rel)}ms 耗时${Math.round(e - s)}ms`);
}
// 同步函数计时：窗口外几乎零开销（直接调用）
export function probeSpan(label, fn) {
  if (!active) return fn();
  const s = performance.now();
  try { return fn(); } finally { record(label, s, performance.now()); }
}
// 异步函数计时：记录从开始到结束的整段时间
export async function probeSpanAsync(label, fn) {
  if (!active) return fn();
  const s = performance.now();
  try { return await fn(); } finally { record(label, s, performance.now()); }
}
