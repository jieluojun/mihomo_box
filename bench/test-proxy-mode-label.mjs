#!/usr/bin/env node
// ============================================================
// 主页「接管方式」选中态回归
// ------------------------------------------------------------
// 这一行三个按钮（TUN / eBPF / Tproxy）的选中值是 proxyModeLabel() 算出来的，
// 而三条接管通道的「真值」来自完全不同的地方：
//   · TUN     —— YAML 的 tun.enable，或 listeners 里有一条 type: tun
//   · eBPF    —— listeners 里 type: ebpf 且 local/shared 至少一角色开启
//   · Tproxy  —— 模块设置项（status.tproxy）+ 运行态短串（status.tproxy_state）
// 踩过的坑：
//   ① 只看 status.tproxy === 'true' 就把 Tproxy 算成已接管，可开关打开后规则
//      还在对账（standby / pending），实际一条流量都没接管 —— 界面在撒谎；
//   ② 深色主题下「未用滑块的 .seg」选中按钮底色是 --card-2(#232329)，
//      比未选中的 --fill(#26262C) 还深一档，选中反而更「凹」，
//      肉眼就是三个灰块（真机截图复现）。现在改成 accent 蓝。
//
// 本测试不依赖 jsdom：直接从 app.js 抽出三个纯函数单独求值，
// 逐一喂真机可能出现的 status/cfg 组合。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'webroot/ui/js/app.js');
const CSS = path.join(ROOT, 'webroot/ui/css/style.css');
const src = fs.readFileSync(APP, 'utf8');
const css = fs.readFileSync(CSS, 'utf8');

let pass = 0;
const fails = [];
const ok = (cond, name) => { if (cond) pass++; else fails.push(name); };

// 按花括号配对抽出一个函数体（源码里函数之间没有其他同名定义）
function pickFn(name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return null;
  let depth = 0;
  const open = src.indexOf('{', i);
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (!depth) return src.slice(i, k + 1); }
  }
  return null;
}

const parts = ['tproxyReached', 'configuredProxyModeLabel', 'proxyModeLabel'].map(pickFn);
ok(parts.every(Boolean), 'app.js 里应能找到 tproxyReached / configuredProxyModeLabel / proxyModeLabel');
if (parts.every(Boolean)) {
  // ebpfRoles 是 pages-config.js 的导出，这里给一个等价的最小实现（只判 local/shared）
  const ebpfRoles = (x) => ({
    localOn: !!(x && x.local && x.local.enable),
    sharedOn: !!(x && x.shared && x.shared.enable),
  });
  const factory = new Function('ebpfRoles', 'proxyModeBusy', 'proxyModeTarget',
    parts.join('\n') + '\nreturn { proxyModeLabel, configuredProxyModeLabel, tproxyReached };');
  const api = factory(ebpfRoles, false, null);

  const label = (status, cfg, dirty = false) => {
    const state = { status, cfg, dirty, cfgError: '' };
    // proxyModeLabel 直接读模块级 state，这里用同样的形状喂进去
    const f = new Function('ebpfRoles', 'state', 'proxyModeBusy', 'proxyModeTarget',
      parts.join('\n') + '\nreturn proxyModeLabel(state.status);');
    return f(ebpfRoles, state, false, null);
  };

  const cases = [
    // [说明, status, cfg, dirty, 期望]
    ['TUN 写在 YAML（status 也回读 tun）',
      { proxy_mode: 'tun', tproxy: 'false' }, { tun: { enable: true } }, false, 'tun'],
    ['TUN 只在 listeners 里（tun 入站条目）',
      { tproxy: 'false' }, { listeners: [{ type: 'tun' }] }, false, 'tun'],
    ['eBPF 入站（local 开）',
      { proxy_mode: 'ebpf', tproxy: 'false' }, { listeners: [{ type: 'ebpf', local: { enable: true } }] }, false, 'ebpf'],
    ['eBPF 入站（shared 开）',
      { tproxy: 'false' }, { listeners: [{ type: 'ebpf', shared: { enable: true } }] }, false, 'ebpf'],
    ['eBPF 条目存在但两角色都关 → 不算接管',
      { tproxy: 'false' }, { listeners: [{ type: 'ebpf', local: { enable: false }, shared: { enable: false } }] }, false, '无'],
    ['Tproxy 已接管（on:）',
      { tproxy: 'true', tproxy_state: 'on:port=7894:v6=off:app=all' }, {}, false, 'tproxy'],
    ['Tproxy 对账中就位（holding:）',
      { tproxy: 'true', tproxy_state: 'holding:port=7894:v6=off:2/6:app=all' }, {}, false, 'tproxy'],
    ['Tproxy 开关开着但规则未装（standby）→ 不能算接管',
      { tproxy: 'true', tproxy_state: 'standby' }, {}, false, '无'],
    ['Tproxy 开关开着但内核在起（pending）→ 不能算接管',
      { tproxy: 'true', tproxy_state: 'pending' }, {}, false, '无'],
    ['Tproxy 开关残留 true 但短串 off（已停）→ 不能算接管',
      { tproxy: 'true', tproxy_state: 'off' }, {}, false, '无'],
    ['什么都没开 → 无',
      { tproxy: 'false', tproxy_state: 'off' }, {}, false, '无'],
    ['草稿态：改了 tun.enable 未保存 → 走草稿',
      { proxy_mode: 'ebpf', tproxy: 'false' }, { tun: { enable: true } }, true, 'tun'],
    ['草稿态：草稿里既无 tun 也无 ebpf，但 Tproxy 在接管',
      { tproxy: 'true', tproxy_state: 'on:port=7894:v6=off:app=all' }, { tun: { enable: false } }, true, 'tproxy'],
  ];

  for (const [name, status, cfg, dirty, want] of cases) {
    const got = label(status, cfg, dirty);
    ok(got === want, `${name}（实际 ${got}，期望 ${want}）`);
  }

  // tproxyReached 自身：两个字段必须一起判
  ok(api.tproxyReached(true, { tproxy: 'true', tproxy_state: 'on:port=1' }) === true, 'tproxyReached(true) 在 on: 时应为真');
  ok(api.tproxyReached(true, { tproxy: 'true', tproxy_state: 'standby' }) === false, 'tproxyReached(true) 在 standby 时应为假');
  ok(api.tproxyReached(true, { tproxy: 'false', tproxy_state: 'on:port=1' }) === false, 'tproxyReached(true) 在设置项为 false 时应为假');
  ok(api.tproxyReached(false, { tproxy: 'false' }) === true, 'tproxyReached(false) 在关闭时应为真');
}

// ---------- 选中态的可见性（CSS） ----------
{
  // 无滑块的 .seg 选中按钮不能再用 --card-2：深色下它比 --fill 还深
  const rule = css.match(/\.seg:not\(\.has-ind\) button\.on \{([\s\S]*?)\}/);
  ok(!!rule, 'CSS 应有 .seg:not(.has-ind) button.on 规则');
  if (rule) {
    ok(/var\(--accent\)/.test(rule[1]), '选中按钮应用 accent 蓝（不能用 --card-2，深色下几乎看不见）');
    ok(!/var\(--card-2\)/.test(rule[1]), '选中按钮不应使用 --card-2');
  }
  // 深色主题里 --card-2 确实比 --fill 深（顺序反过来就会重现 bug）
  const dark = css.match(/html\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
  ok(!!dark, 'CSS 应有深色主题变量块');
}

if (fails.length) {
  console.error('proxy-mode-label regression: FAIL');
  fails.forEach((f) => console.error('  FAIL - ' + f));
  process.exit(1);
}
console.log(`proxy-mode-label regression: PASS (${pass} checks)`);
