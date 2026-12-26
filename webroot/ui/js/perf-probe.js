// 临时诊断：切入代理页时记录帧间隔与长任务，写进「界面日志」（可在日志页复制）。
// 不依赖 DevTools，真机上直接可用。定位完成后整文件删除，并去掉 app.js 里的调用。
import { uiLog } from './core.js';

const WINDOW_MS = 1500;
const longTasks = [];          // { start, dur }，start 为 performance.now() 时间轴
let observing = false;
let switchNo = 0;

function observeLongTasks() {
  if (observing || typeof PerformanceObserver === 'undefined') return;
  observing = true;
  try {
    const po = new PerformanceObserver(list => {
      for (const e of list.getEntries()) longTasks.push({ start: e.startTime, dur: e.duration });
      if (longTasks.length > 300) longTasks.splice(0, 100);
    });
    po.observe({ type: 'longtask', buffered: false });
  } catch (_) { /* 旧内核不支持 longtask：只剩帧间隔 */ }
}

// 在 showPage 里、切换显隐之前调用。返回 { addNote(k, v) } 供调用方补充数据。
export function startProxySwitchProbe(wasMounted) {
  observeLongTasks();
  const no = ++switchNo;
  const t0 = performance.now();
  const notes = {};
  const frames = [];
  let last = t0;
  const tick = (t) => {
    frames.push(t - last);
    last = t;
    if (t - t0 < WINDOW_MS) requestAnimationFrame(tick);
    else finish();
  };
  const finish = () => {
    const gaps = frames.slice(1).map(f => Math.round(f));
    const lts = longTasks
      .filter(x => x.start >= t0 && x.start <= t0 + WINDOW_MS)
      .map(x => `@${Math.round(x.start - t0)}ms 持续${Math.round(x.dur)}ms`);
    uiLog('warn', `性能探针 第${no}次切入代理页`, {
      首次进入: !wasMounted,
      最大帧间隔_ms: gaps.length ? Math.max(...gaps) : 'n/a',
      超过34ms的帧数: gaps.filter(g => g > 34).length,
      长任务: lts.length ? lts.join('；') : '无',
      ...notes,
    });
  };
  requestAnimationFrame(tick);
  return {
    addNote(key, value) { notes[key] = value; },
  };
}
