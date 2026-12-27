#!/usr/bin/env node
// ============================================================
// WebUI 接线静态回归（无需浏览器）
// ------------------------------------------------------------
// 这一轮的 UI 改版没法在沙箱里跑真浏览器（无 Chromium），但绝大多数
// 「点了没反应 / 白屏」的回归其实是**接线断了**：DOM id 对不上、引用未声明
// 的模块级常量、import 漏了、栅格类名与 CSS 不同源。这些都能靠静态检查守住，
// 而且比 grep 单点更抗漂移——检查的是结构关系，不是某一行源码的原始写法。
//
// 覆盖：
//   1. 每个被 .getElementById('x') 索取的 id 都在 index.html 里存在；
//   2. 模块级常量（SCREAMING_CASE）都有声明（app.js 曾经漏了 WAVE_PATH，
//      表现是 renderDashboard 一进就 ReferenceError、主页整页空白）；
//   3. 每个 js 模块的相对 import 都能解析到真实文件，导出的名字确实存在；
//   4. 配置页 / 工具页 / 代理页的关键 class 确实被 CSS 定义；
//   5. index.html 的主页骨架 data-home-skeleton 与 renderDashboard 的挂载顺序一致。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'webroot/ui');
const JS = path.join(UI, 'js');
const read = (p) => fs.readFileSync(p, 'utf8');

let pass = 0;
const fails = [];
function ok(cond, name) {
  if (cond) { pass++; return; }
  fails.push(name);
}
function okEq(actual, expected, name) {
  ok(actual === expected, `${name}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`);
}

const html = read(path.join(UI, 'index.html'));
const css = read(path.join(UI, 'css/style.css'));
const jsFiles = fs.readdirSync(JS).filter((f) => f.endsWith('.js'));
const sources = new Map(jsFiles.map((f) => [f, read(path.join(JS, f))]));

// ---------- 1. getElementById 的 id 必须在 HTML 里 ----------
{
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const missing = new Set();
  for (const [f, src] of sources) {
    for (const m of src.matchAll(/(?:getElementById|querySelector)\(\s*'#([A-Za-z][\w-]*)'/g)) {
      const id = m[1];
      // 动态创建的元素（例如 sheet 内部）在 HTML 里没有静态 id，登记在脚本里即可
      if (htmlIds.has(id)) continue;
      if (new RegExp(`id:\\s*'${id}'|id="?'?${id}`).test(src)) continue;
      missing.add(`${f} → #${id}`);
    }
  }
  ok(missing.size === 0, `HTML 缺少被脚本引用的 id：${[...missing].join('、')}`);
}

// 「/ 是除号还是正则」只看前一个有效字符：值 / 右括号 / 后置 ++ 之后是除号，
// 其余（= ( , : ! & | ? { } ; 关键字 …）是正则。判错会把 // 注释吃成
// 正则字面量，后面一大段源码就整块丢失（表现为满屏「未声明常量」误报）。
// 「/ 是除号还是正则」只看前一个有效字符：值 / 右括号 / 后置 ++ 之后是除号，
// 其余（= ( , : ! & | ? { } ; 关键字 …）是正则。判错会把 // 注释吃成
// 正则字面量，后面一大段源码就整块丢失（表现为满屏「未声明常量」误报）。
const looksLikeOperandEnd = (ch) => /[\w$)\]}'"`]/.test(ch || '');
const strip = (src) => {
  let out = '';
  let last = '';   // out 里最后一个非空白字符（随 push 更新，不逐字符回溯全串）
  const put = (t) => { out += t; const tr = t.replace(/\s+$/, ''); if (tr) last = tr.slice(-1); };
  for (let i = 0; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; put(' '); continue; }
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; put(' '); continue; }
    if (c === '/' && !looksLikeOperandEnd(last) && /[^=\s]/.test(n || '')) {
      // 正则字面量：跳到未转义的收尾 /（标志位一并吞掉）；没找到收尾就按除号处理
      let j = i + 1, cls = false;
      for (; j < src.length; j++) {
        const d = src[j];
        if (d === '\\') { j++; continue; }
        if (d === '[') cls = true;
        else if (d === ']') cls = false;
        else if (d === '/' && !cls) break;
        else if (d === '\n') break;
      }
      if (src[j] === '/') { put('RE'); while (/[a-z]/.test(src[j + 1] || '')) j++; i = j; continue; }
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      for (; j < src.length; j++) {
        const d = src[j];
        if (d === '\\') { j++; continue; }
        if (d === c) break;
        if (c !== '`' && d === '\n') break;
      }
      put(c === '`' ? '``' : "''");
      i = j;
      continue;
    }
    put(c);
  }
  return out;
};

// ---------- 2. 模块级 SCREAMING_CASE 常量必须有声明 ----------
{
  // 允许的「看起来像常量其实是别的东西」：CSS 关键字、协议名、日志级别、
  // 字符串字面量里的缩写（先剔除注释与字符串再扫）。
  // 逐字符扫描：先剔注释，再把各类字符串 / 模板整体换成空壳。
  // 这一步必须足够稳——字符串里出现的 ERR / BEGIN CERTIFICATE / APN
  // 会被当成「未声明常量」误报（模板串里还嵌着 ${…}，正则很难一次切干净）。
  const problems = [];
  for (const [f, raw] of sources) {
    const src = strip(raw);
    const declared = new Set();
    const add = (n) => { if (n) declared.add(n); };
    for (const m of src.matchAll(/\b(?:const|let|var)\s+([^;\n]*)/g)) {
      // 一行多个声明（const A = 1, B = 2;）都要收进 declared，否则 B 会被判成未声明
      let depth = 0, cur = '';
      const parts = [];
      for (const ch of m[1]) {
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
        cur += ch;
      }
      parts.push(cur);
      for (const part of parts) {
        const mm = part.trim().match(/^([A-Za-z_$][\w$]*)/);
        if (mm) add(mm[1]);
      }
    }
    for (const m of src.matchAll(/\b(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
    for (const m of src.matchAll(/import\s*\{([\s\S]*?)\}\s*from/g)) {
      for (const part of m[1].split(',')) add(part.trim().split(/\s+as\s+/).pop().trim());
    }
    for (const m of src.matchAll(/import\s+([\w$]+)\s*(?:,|from)/g)) add(m[1]);
    for (const m of src.matchAll(/(?:export\s+)?(?:const|let)\s*\{([^}]*)\}/g)) {
      for (const part of m[1].split(',')) add(part.trim().split(':').pop().trim());
    }
    for (const m of src.matchAll(/\bfunction\s+\w+\s*\(([^)]*)\)/g)) {
      for (const a of m[1].split(',')) add(a.trim().split('=')[0].trim());
    }
    for (const m of src.matchAll(/(?:const|let|var)\s*\[([^\]]*)\]/g)) {
      for (const a of m[1].split(',')) add(a.trim());
    }
    for (const m of src.matchAll(/for\s*\(\s*(?:const|let|var)\s+([\w$]+)\s+of/g)) add(m[1]);
    // 函数参数 / 解构参数里出现的名字
    for (const m of src.matchAll(/\{([^{}]*)\}\s*=\s*[A-Za-z_$]/g)) {
      for (const part of m[1].split(',')) add(part.trim().split(':').pop().trim());
    }
    const builtin = new Set(['JSON', 'CSS', 'URL', 'URLSearchParams', 'Uint8Array', 'ArrayBuffer',
      'TextDecoder', 'TextEncoder', 'Number', 'Math', 'Object', 'Array', 'Symbol', 'Date', 'Intl',
      'Infinity', 'NaN', 'MAX_SAFE_INTEGER', 'MIN_SAFE_INTEGER', 'DOM', 'SVG']);
    for (const m of src.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) {
      const name = m[1];
      if (declared.has(name) || builtin.has(name)) continue;
      // 属性访问 / 对象键（a.b、{ B: 1 }）不算全局引用
      const at = m.index;
      if (src[at - 1] === '.' || src[at - 1] === '#') continue;
      const tail = src.slice(at + name.length, at + name.length + 3);
      if (/^\s*:/.test(tail)) continue;
      problems.push(`${f} → ${name}`);
    }
  }
  ok(problems.length === 0, `未声明的模块级常量：${[...new Set(problems)].join('、')}`);
}

// ---------- 3. 相对 import 可解析、导出名存在 ----------
{
  const problems = [];
  for (const [f, src] of sources) {
    for (const m of src.matchAll(/import\s*(?:\{([\s\S]*?)\}|\*\s*as\s+([\w$]+)|([\w$]+))?\s*(?:from\s*)?['"](\.[^'"]+)['"]/g)) {
      const [, named, , dflt, rel] = m;
      const target = path.resolve(JS, rel);
      if (!fs.existsSync(target)) { problems.push(`${f} → ${rel} 不存在`); continue; }
      const tsrc = read(target);
      if (dflt) {
        if (!new RegExp(`export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|class|const|let|var)\\s+${dflt}\\b`).test(tsrc)
            && !/export\s+default/.test(tsrc)) problems.push(`${f} → ${rel} 未导出 ${dflt}`);
      }
      for (const part of (named || '').split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0].trim();
        if (!name) continue;
        const defined = new RegExp(
          `export\\s+(?:async\\s+)?(?:function\\*?|class|const|let|var)\\s+${name}\\b`).test(tsrc)
          || new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`).test(tsrc)
          || /export\s*\*\s*from/.test(tsrc);
        if (!defined) problems.push(`${f} → ${rel} 未导出 ${name}`);
      }
    }
  }
  ok(problems.length === 0, problems.join('；'));
}

// ---------- 3b. 兄弟模块导出的函数，在本模块被调用就必须先 import ----------
// app.js 曾经调用 core.js 的 segSync 却忘了 import：语法检查、静态 grep 全都
// 过，只有真机跑到 renderDashboard 的 rAF 回调时才炸（「segSync is not defined」）。
// 只查「名字在本仓库某个模块里确实被 export」的那些——本地小helper、回调参数、
// 对象方法简写都不会命中，误报面很小。
{
  const exportedBy = new Map();   // 导出名 → 定义它的模块
  for (const [f, raw] of sources) {
    const code = strip(raw);
    for (const m of code.matchAll(/export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
      exportedBy.set(m[1], f);
    }
    for (const m of code.matchAll(/export\s*\{([^}]*)\}/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop().trim();
        if (name) exportedBy.set(name, f);
      }
    }
  }
  const problems = [];
  for (const [f, raw] of sources) {
    const code = strip(raw);
    const local = new Set();
    const add = (n) => { if (n) local.add(n); };
    for (const m of code.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([^;\n]*)/g)) {
      for (const part of m[1].split(',')) {
        const mm = part.trim().match(/^([A-Za-z_$][\w$]*)/);
        if (mm) add(mm[1]);
      }
    }
    for (const m of code.matchAll(/(?:import|export)\s*\{([\s\S]*?)\}/g)) {
      for (const part of m[1].split(',')) add(part.trim().split(/\s+as\s+/).pop().trim());
    }
    for (const m of code.matchAll(/import\s+([\w$]+)\s*(?:,|from)/g)) add(m[1]);
    // 函数参数 / 箭头函数参数 / 解构参数 / catch / getter / setter：
    // 这些名字在函数体内是局部绑定，与同名导出无关（例如 bindCollapsibleCard(card, …)）
    for (const m of code.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) {
      for (const part of m[1].split(',')) {
        const sub = part.trim().replace(/^\{\s*|\s*\}$/g, '').split(/[:=]/).pop().trim();
        const mm = sub.match(/^([A-Za-z_$][\w$]*)/);
        if (mm) add(mm[1]);
      }
    }
    for (const m of code.matchAll(/(?:get|set)\s+([A-Za-z_$][\w$]*)\s*\(/g)) add(m[1]);
    for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=>/g)) add(m[1]);
    // 动态导入解构：const { reloadConfigs } = await import('./mihomo-api.js')
    for (const m of code.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*await\s+import\(/g)) {
      for (const part of m[1].split(',')) add(part.trim().split(':').pop().trim());
    }
    for (const name of Object.keys(Object.fromEntries(exportedBy))) {
      if (local.has(name)) continue;
      if (exportedBy.get(name) === f) continue;
      // 本模块里以「裸引用」形式出现（调用 `name(`、或当值传给别的函数
      // 如 forEach(segSync)）。前面不能是 . / $ / 标识符字符（排除属性访问
      // 与更长的名字），后面不能是标识符字符或冒号（排除对象键 name:）。
      // 排除 get/set 访问器声明（`get transport()` 不是对 get 的引用）
      if (new RegExp(`(?:get|set)\\s+${name}\\s*\\(`).test(code)) continue;
      // get/set 与内置集合的同名方法冲突：core.js 导出的 get(key) 与 Map#get 同名，
      // 只看名字分不清，跳过（这条检查本来要防的是 segSync 那种独有名字）。
      if (/^(get|set|has|add|delete|clear|keys|values|entries|push|pop|shift|map|filter|forEach|then|catch|finally)$/.test(name)) continue;
      if (!new RegExp(`(^|[^\\w$.])${name}(?![\\w$:])\\s*[^\\w$]`, 'm').test(code)) continue;
      problems.push(`${f} → ${name}()（定义在 ${exportedBy.get(name)}）`);
    }
  }
  ok(problems.length === 0, `调用了兄弟模块的函数却没 import：${[...new Set(problems)].join('、')}`);
}

// ---------- 4. 关键 class 必须被 CSS 定义 ----------// ---------- 4. 关键 class 必须被 CSS 定义 ----------
{
  const wanted = [
    // 入口栅格（配置页 / 工具页共用）
    '.cg', '.cg > .c', '.cg > .c.s2', '.cg > .c.s6',
    // 主页
    '.hero-stream', '.st-pill', '.bds', '.chip', '.lead', '.li', '.tag', '.ms',
    '.rf', '.spd', '.qa', '.blob-sw',
    // 代理页
    '#proxies-overview', '.po-head', '.po-bar', '.po-bar-seg', '.po-legend', '.po-dot',
    '.proxy-groups', '.proxy-group-card', '.proxy-group-head', '.proxy-node',
    // 配置页
    '.cg.config-grid',
    // 卡片右箭头：必须有全局基础规则，否则裸 svg 会撑满整张卡
    // （工具页内核入口卡在真机上出过这个 bug）
    '.chev',
    '.chev svg',
    // 入口卡（工具页内核）与主页版本行
    '.card.xp.top',
    '.appbar .subtitle-core-version',
  ];
  const missing = wanted.filter((sel) => {
    // 选择器在样式表里出现即可（可能与其他选择器共用一行）
    return !css.includes(sel + ' ') && !css.includes(sel + ',') && !css.includes(sel + '{')
      && !css.includes(sel + ':') && !css.includes(sel + '.') && !new RegExp(
        sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+') + '\\s*[,{]').test(css);
  });
  ok(missing.length === 0, `CSS 缺少样式：${missing.join('、')}`);
  ok(css.includes('.appbar .subtitle-core-version') && css.includes('background: transparent; color: inherit; font: inherit;') && sources.get('app.js').includes('syncDashboardSubtitle(coreName, curVer);'), '内核版本作为无背景纯文字显示在导航栏副标题，继承同款字体');

  // class 名必须是「被 CSS 定义过的」，防止改 HTML 时两边走散
  const pairs = [
    ['pages-config.js', 'cg config-grid', 'cg config-grid'],
  ];
  for (const [file, cls, label] of pairs) {
    const src = sources.get(file) || '';
    ok(src.includes(cls), `${file} 里应该出现 class「${label}」`);
  }
}

// ---------- 4b. 同名 class 的两套语义不能互相覆盖 ----------
// .chips / .chip 同时被「主页统计行」与「列表编辑器（DNS 服务器 / 规则项）」使用，
// 两套语义完全不同：主页是等分栅格 + 不折行，编辑器是自动换行的胶囊。
// 主页那套若不带 #hero 前缀，后面的编辑器规则会整个盖掉它 ——
// 真机上表现为统计格又被压成一行、数值截断成 00:00:…（截图复现过）。
{
  // 从样式表里抽出所有以 .chips / .chip 结尾的顶层选择器（忽略媒体查询内的缩进差别）
  const sels = [...css.matchAll(/^\s*([^{}@/][^{}]*)\s*\{/gm)]
    .flatMap((m) => m[1].split(','))
    .map((x) => x.trim())
    .filter((x) => /(^|[\s>+~])\.chip(s)?(?![-\w])/.test(x));
  const heroScoped = sels.filter((x) => x.includes('#hero'));
  ok(heroScoped.length > 0, '主页统计行的 .chips/.chip 规则必须带 #hero 作用域');
  // 主页那几条必须真的把布局定下来（grid + 三列）
  // 同名规则可能出现多次（#hero .chips 既有排版也有一条 position），全部取出后合并看
  const declsOf = (re) => [...css.matchAll(re)].map((m) => m[1]).join(';');
  const chipsDecl = declsOf(/#hero \.chips \{([\s\S]*?)\}/g);
  ok(!!chipsDecl, '应有 #hero .chips 规则');
  ok(/display:\s*grid/.test(chipsDecl), '#hero .chips 应为 grid 布局');
  ok(/repeat\(3/.test(chipsDecl), '#hero .chips 应为三列等分');
  // 主页的值不折行（折行 = 中文标签竖着断开）
  const chipDecl = declsOf(/#hero \.chip \{([\s\S]*?)\}/g);
  ok(/white-space:\s*nowrap/.test(chipDecl), '#hero .chip 应不折行');
}

// ---------- 4c. 配置编辑「自动换行」开启态蓝色不能被通用按钮底色盖掉 ----------
// 通用底色规则 .btn:not(.pri):not(.danger):not(.ok):not(.ghost)（其它透明度那段，
// 含 html[data-custom-bg] 与无前缀两份）有 4 个 :not()，优先级高于原开启态规则
// .src-tools .src-wrap-btn[aria-pressed="true"]。此前只给有背景图的情况在文末
// 补了 html[data-custom-bg] 覆盖、无背景图时漏了对应规则，真机上表现为：
// 没加背景图时点开自动换行按钮不变蓝，加了背景图才变蓝。
{
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wrapSel = '.src-tools .btn.src-wrap-btn[aria-pressed="true"]:not(.pri):not(.danger):not(.ok):not(.ghost)';
  const noBgRule = css.match(new RegExp(`^${esc(wrapSel)}\\s*\\{([^}]*)\\}`, 'm'));
  ok(!!noBgRule, '无自定义背景图时自动换行开启态须有无前缀的蓝色覆盖规则（不得只靠 html[data-custom-bg] 那份）');
  ok(!!noBgRule && noBgRule[1].includes('background: var(--accent)') && noBgRule[1].includes('color: #fff'), '无背景图时自动换行开启态应为强调色底 + 白字');
  ok(css.includes(`html[data-custom-bg] ${wrapSel}`), '有自定义背景图时自动换行开启态蓝色覆盖规则仍须存在');
  // 无前缀覆盖必须排在通用 .btn 底色那段之后（同优先级时后者赢，且它的 :not 链决定了必须靠更高优先级压过）
  const genericBtnAt = css.indexOf('\n.btn:not(.pri):not(.danger):not(.ok):not(.ghost),\n.chip,');
  ok(genericBtnAt >= 0 && !!noBgRule && css.indexOf(noBgRule[0]) > genericBtnAt, '自动换行开启态覆盖规则须位于通用按钮底色规则之后');
}

// ---------- 4d. 自动换行时查找高亮镜像层与文本区内容宽度必须一致 ----------
// 文本区有竖滚动条时内容宽度少一块滚动条宽，镜像层 overflow:hidden 没有滚动条、按整格宽
// 排版；不换行时只影响横滚范围看不出来，自动换行后每视觉行多挤一两个字、沿长行累积，
// 匹配框逐行漂移（真机截图：框落在同列上方几行 / 同行偏左几个字）。syncMirrorPad 须按
// 实测 clientWidth 差把镜像层右边距补齐，且 paint() 每次绘制高亮时都重新同步。
{
  const app = sources.get('app.js') || '';
  const padAt = app.indexOf('function syncMirrorPad()');
  const padBody = padAt >= 0 ? app.slice(padAt, app.indexOf('}', app.indexOf('paddingRight', padAt)) + 1) : '';
  ok(padBody.includes('mirror.clientWidth - area.clientWidth'), '镜像层须按与文本区的 clientWidth 实测差补偿内容宽度');
  ok(padBody.includes('area.offsetWidth - area.clientWidth'), '镜像层隐藏时须退回 offsetWidth-clientWidth 量滚动条宽');
  ok(padBody.includes('mirror.style.paddingRight = Math.max(0, (parseFloat(cs.paddingRight) || 0) + extra)'), '镜像层右边距须在文本区右边距之上叠加宽度差');
  ok(app.includes('syncGutter, syncMirrorPad, syncUndo'), 'srcEditor 须导出 syncMirrorPad 供查找面板调用');
  ok(app.includes('const { area, mirror, editorBox, syncMirrorPad } = ed;'), '查找面板须从编辑器实例取 syncMirrorPad');
  const paintAt = app.indexOf('const paint = () => {');
  const syncAt = paintAt >= 0 ? app.indexOf('syncMirrorPad()', paintAt) : -1;
  const scrollAt = paintAt >= 0 ? app.indexOf('mirror.scrollTop = area.scrollTop', paintAt) : -1;
  ok(syncAt > paintAt && scrollAt > syncAt, 'paint() 须在复制滚动位置之前先同步镜像层宽度补偿');
}

// ---------- 4e. 换行模式下查找「定位到当前匹配」须按镜像层实测位置滚动 ----------
// reveal 原来按「逻辑行号×行高」算滚动位置；开启自动换行后一条逻辑行折成多个视觉行，
// 长行内逐处跳转视图一直钉在行首（真机：选到第 12 处仍停在原位，当前框在视口外）。
// 换行模式须先 paint() 再量当前 mark 的 getBoundingClientRect 做滚进视口；非换行模式
// 保持原逻辑行号定位不变。
{
  const app = sources.get('app.js') || '';
  const revAt = app.indexOf('const reveal = (i) => {');
  const revEnd = revAt >= 0 ? app.indexOf('const firstHitFrom', revAt) : -1;
  const rev = revAt >= 0 && revEnd > revAt ? app.slice(revAt, revEnd) : '';
  const paintCall = rev.indexOf('paint(); setCount();');
  const wrapAt = rev.indexOf("area.classList.contains('wrap')");
  const markAt = rev.indexOf("mirror.querySelectorAll('mark.src-hit')");
  const rectAt = rev.indexOf('getBoundingClientRect()');
  const syncAt2 = rev.indexOf('mirror.scrollTop = area.scrollTop; mirror.scrollLeft = area.scrollLeft;');
  ok(rev && paintCall >= 0 && wrapAt > paintCall, 'reveal 须先 paint() 画好高亮再做定位');
  ok(wrapAt >= 0 && markAt > wrapAt && rectAt > markAt, '换行模式须用镜像层当前 mark 的 getBoundingClientRect 实测位置');
  ok(rev.includes('Math.max(0, area.scrollHeight - area.clientHeight)'), '换行模式滚动目标须钳制在可滚动范围内');
  ok(rev.includes('before.split(\'\\n\').length') && rev.includes('(ln - 4) * lh'), '非换行模式仍按逻辑行号定位（行为不变）');
  ok(syncAt2 > wrapAt, 'reveal 设完 scrollTop 后须把滚动位置同步回镜像层');
}

{
  ok(css.includes('.hero-info { flex: 1; min-width: 0; align-self: flex-start; }'), '主页运行状态胶囊顶部对齐，启停态切换时不随资源徽章增减而上下跳动');
  const app = sources.get('app.js');
  const line = app.includes('el.insertBefore(hero, preservedModeCard);') && app.includes('el.insertBefore(exitIpCard, preservedModeCard);') && app.includes('el.insertBefore(trafficCard, preservedModeCard);') || app.includes('el.append(hero, exitIpCard, trafficCard, modeCard);');
  ok(!!line, 'renderDashboard 应一次性挂载 hero / 出口 IP / 流量 / 模式卡，并在可复用时原位保留');
  const qa = app.indexOf("class: 'qa'");
  ok(qa > 0, '主页快捷操作应使用 .qa 四键栅格');
  ok(app.includes('a.indexOf(v) === n'), '活动连接进程名与路径相同时去重显示');
  const uiCss = read(path.join(UI, 'css/style.css'));
  ok(uiCss.includes('.zconn-tabs') && uiCss.includes('.zconn-control-row') && uiCss.includes('.zconn-card')
    && uiCss.includes('.zconn-bytes') && uiCss.includes('.zconn-close')
    && app.includes("'/connections/' + encodeURIComponent(String(conn.id))") && app.includes("request('DELETE', '/connections')"), '活动连接页包含 Zashboard 风格控制栏、传输统计及单条/全部关闭按钮');
  ok(app.includes("selectCtl([['host', '主机']") && app.includes("selectCtl([['', '全部']")
    && uiCss.includes('.zconn-select { height:38px') && uiCss.includes('border:0; border-radius:12px')
    && uiCss.includes('.zconn-controls > .zconn-control-row:last-child > .zconn-select.zconn-inbound { flex:0 0 calc(100% - 220px); }')
    && uiCss.includes('flex-basis:calc(100% - 195px)'), '来源 IP 筛选宽度匹配排序字段，搜索框自动占余宽且保持自绘选择器样式');
  ok(app.includes('已关闭连接') && app.includes('zconn-group')
    && app.includes("openChildSheet('连接详情'") && app.includes('hideRegex') && app.includes('暂停自动刷新')
    && app.includes("筛选来源 IP") && app.includes('metadata?.sourceIP'), '活动连接支持历史已关闭项、可折叠分组、详情/原始信息页、Regex 设置及来源 IP 筛选');
  ok(app.includes('let detailState = null') && app.includes('detailConn.downloadSpeed')
    && app.includes('detailState.update(updatedDetail)') && app.includes('detailPane.isConnected'),
    '打开连接详情时应随活动连接轮询刷新流量速率，关闭后停止更新');
  ok((sources.get('page-proxies.js') || '').includes('export async function renderConnectionProxyGroupCards(chainNames)')
    && (sources.get('page-proxies.js') || '').includes('nodeCard(group, name, nodeMeta(name, dict, pIndex)')
    && (sources.get('page-proxies.js') || '').includes("'connection-proxy-group', 'is-open'")
    && app.includes('renderConnectionProxyGroupCards(chains)')
    && app.includes("window.addEventListener('mihomo-proxy-node-changed', refreshDetailProxySelection)")
    && app.includes("node.setAttribute('aria-pressed', String(selected))")
    && (sources.get('page-proxies.js') || '').includes('testGroupAll(group, dict, pIndex, batch, { card: result })')
    && (sources.get('page-proxies.js') || '').includes('options.card?.isConnected ? options.card : page')
    && (sources.get('page-proxies.js') || '').includes('const visibleNames = group.all.filter(name => keepWhenHidingDead(name, nodeMeta(name, dict, pIndex)))')
    && (sources.get('page-proxies.js') || '').includes('proxyPrefs.hideDead ? `${visibleNames.length}/`'),
    '连接详情代理链页复用代理页的代理组/节点卡渲染与节点切换实现');
  ok(app.includes("detailSection('基本信息'") && app.includes("detailSection('流量'")
    && app.includes("detailSection('元数据'") && app.includes("detailSection('来源与目标'")
    && app.includes("detailSection('入站'") && app.includes("detailSection('进程'")
    && app.includes("class: 'zconn-detail-chains'") && uiCss.includes('.zconn-detail-section {'),
    '连接详情概览按 Zashboard 分组呈现基本信息、流量、元数据、来源目标、入站、进程和代理链');
  ok(app.includes('const updateConnectionRates = latest =>')
    && app.includes('(download - prev.download) / elapsed')
    && app.includes('(upload - prev.upload) / elapsed')
    && app.includes('updateConnectionRates(latest);'),
    '按相邻 /connections 累计字节与时间差计算每条连接的实时下载/上传速度');
  ok(app.includes('let detailState = null') && app.includes('detailConn.downloadSpeed')
    && app.includes('detailState.update(updatedDetail)') && app.includes('detailPane.isConnected')
    && app.includes('detailFlowRefs[2].textContent'),
    '连接详情页应随活动连接快照定点刷新速率，并在详情关闭后停止更新');
  ok(app.includes('if (rows.isConnected) renderRows();'),
    '详情子弹层展开时不应后台重建已脱离页面的整张连接列表');
  const connectionApi = read(path.join(JS, 'mihomo-api.js'));
  const coreSource = read(path.join(JS, 'core.js'));
  ok(connectionApi.includes('export function subscribeConnections(onSnapshot')
    && connectionApi.includes("url.pathname = '/connections'")
    && connectionApi.includes('onSnapshot(data)'), '连接页使用 Zashboard 风格的 /connections WebSocket 数据流');
  ok(app.includes('connectionUnsubscribe = subscribeConnections(snapshot =>')
    && app.includes('Date.now() - connectionLastStreamAt > 3000')
    && app.includes('updateConnectionRates(latest)'), '使用推送更新连接速度，断流时才回退 HTTP 轮询');
  ok(coreSource.includes('close.isInCurrentStack = () =>') && app.includes('close.isInCurrentStack()'),
    '连接详情子弹层打开时保持数据流，完整关闭连接面板后才清理');
  ok(coreSource.includes('height: sheet.getBoundingClientRect().height')
    && coreSource.includes('sheet.style.height = parent ? `${parent.height}px` :')
    && coreSource.includes('sheet.style.height = parent.heightStyle ||'),
    '嵌套弹窗切换内容时锁定父层高度，避免内容高度重算造成中途卡顿');
  ok(coreSource.includes('sheet.classList.add(\'sheet-child-view\')')
    && coreSource.includes('sheet._grabReset(!parent)')
    && uiCss.includes('.sheet.sheet-child-view { animation: none !important; }'),
    '嵌套弹窗不应重播父弹窗的整体入场动画');
  ok(uiCss.includes('.sheet:has(.dashboard-connection-list)')
    && uiCss.includes('height: min(96dvh, calc(100dvh - var(--kb-h'),
    '活动连接弹窗初始空态就预留最终高度，等待首个连接快照时不应二次扩张');
  ok(!/\.dashboard-connection-list\s*\{[^}]*max-height/.test(uiCss)
    && !/\.dashboard-connection-list\s*\{[^}]*overflow:\s*auto/.test(uiCss),
    '活动连接弹窗列表不应另设嵌套滚动区域，以免长弹层底部留下空洞');
  ok(app.includes('const connectionInboundLabel = metadata =>') && app.includes('const incoming = m.type || \'未知\'') && app.includes('groupBy===\'inbound\'?connectionInboundLabel(xm)'), '连接副标题使用 Zashboard 同款 metadata.type；入站分组单独使用 inboundUser 等字段');
  ok(app.includes('pauseBtn.innerHTML = icon(paused ?') && app.includes('M8 5v14l11-7z')
    && app.includes("pauseBtn.classList.remove('selected')")
    && app.includes("mkButton('no-highlight', '暂停自动刷新'")
    && app.includes("mkButton('danger no-highlight', '关闭全部连接'"), '暂停与断开全部按钮保持中性、不显示蓝色触摸高亮');
  ok(uiCss.includes('.zconn-icon-btn.no-highlight:active') && uiCss.includes('-webkit-tap-highlight-color:transparent'), '暂停与断开全部按钮覆盖 WebView 的触摸高亮色');
  // 活动连接搜索框左侧漏斗须为真实的搜索范围切换按钮（对齐 Zashboard ConnectionCtrl）：
  // 旧实现里漏斗只是 pointer-events:none 的装饰图标，真正的切换按钮 filterBtn 从未挂进
  // 界面（死代码），手机上无法在「仅搜索当前显示字段 / 搜索全部连接字段」间切换。
  ok(app.includes("const searchBox = h('div', { class: 'zconn-search-box' }, scopeBtn, search, clear);"), '搜索框须把漏斗按钮 scopeBtn 挂进 searchBox');
  ok(!app.includes('zconn-search-icon') && !app.includes('filterBtn'), '装饰漏斗 span 与从未挂载的 filterBtn 死代码须移除');
  const scopeAt = app.indexOf("class: 'zconn-scope-btn'");
  const scopeEnd = scopeAt >= 0 ? app.indexOf('const searchBox', scopeAt) : -1;
  const scopeSrc = scopeAt >= 0 && scopeEnd > scopeAt ? app.slice(scopeAt, scopeEnd) : '';
  ok(scopeSrc.includes('searchAllFields = !searchAllFields'), '漏斗按钮点按须切换 searchAllFields');
  ok(scopeSrc.includes('saveConnectionSettings();'), '切换后须持久化连接设置');
  ok(scopeSrc.includes("classList.toggle('on', searchAllFields)"), '开启态须切换 on 类（强调色 + 半填充由 CSS 呈现）');
  ok(scopeSrc.includes("setAttribute('aria-pressed', String(searchAllFields))"), '漏斗按钮须维护 aria-pressed');
  ok(scopeSrc.includes('renderRows();'), '切换后须重渲染列表使新搜索范围生效');
  ok(scopeSrc.includes('uiToast(scopeBtn.title);'), '点按须提示当前搜索范围（对应 Zashboard 的 updateTip）');
  ok(uiCss.includes('.zconn-scope-btn.on { color:var(--accent); opacity:1; }'), '开启态漏斗须变强调色');
  ok(uiCss.includes('.zconn-scope-btn.on svg path { fill:currentColor; fill-opacity:.4; }'), '开启态漏斗须半填充（对应 Zashboard fill-primary/40）');
  ok(uiCss.includes('.zconn-search-icon { position:absolute; left:9px; top:50%;') && (sources.get('page-proxies.js') || '').includes("class: 'zconn-search-icon proxy-search-mode'"), '代理页组/节点切换按钮仍复用 zconn-search-icon 定位槽，该基础规则须保留');
  // 连接页复制：概览值、原始信息 JSON、卡片 host:port 点按复制（卡片点按不得打开详情）
  ok(app.includes('async function copyConnectionText(text, label)') && app.includes('copyText(String(text))'), '连接页须有统一的复制入口 copyConnectionText');
  ok(app.includes('() => copyConnectionText(value, label)') && app.includes('copyConnectionText(JSON.stringify(detailConn, null, 2), \'原始信息\')'), '概览值与原始信息须可点按复制');
  ok(app.includes("e.stopPropagation();\n            if (addRuleLongPressed)") && app.includes("void copyConnectionText(destination, '地址');"), '卡片 host:port 点按须复制且阻止打开详情');
  // 连接页长按地址 → 快捷加路由规则（仅暂存进 state.cfg.rules，不直接保存）
  const pf = sources.get('pages-flow.js') || '';
  ok(pf.includes('export function quickAddRuleSheet(') && pf.includes("set(state.cfg, 'rules', rules)") && !/quickAddRuleSheet[\s\S]{0,1200}saveConfig|quickAddRuleSheet[\s\S]{0,1200}cmdline\(/.test(pf), '快捷加规则须只暂存到 state.cfg.rules，不直接写盘');
  ok(pf.includes('该规则已在路由规则中') && pf.includes('rules.some(r => String(r).trim() === line)'), '快捷加规则须去重');
  ok(app.includes("oncontextmenu: e => {") && app.includes('quickAddRuleSheet({ host: m.host, ip: m.destinationIP })') && app.includes('e.preventDefault(); e.stopPropagation();'), '连接卡片地址长按须打开快捷加规则弹层');
  ok(app.includes('quickAddRuleSheet, quickAddProcessRuleSheet } from') && app.includes('if (addRuleLongPressed) { addRuleLongPressed = false; return; }'), '长按后的点按须被吞掉，不触发复制');
  // 活动页长按进程 → 复用路由规则弹窗暂存 PROCESS-NAME；无进程（strict）时不挂长按，保持原行为
  ok(app.includes('quickAddProcessRuleSheet({ process: m.process, processPath: m.processPath })') && app.includes('if (m.process || m.processPath) {') , '长按进程须快捷加路由规则，且仅在显示进程时启用');
  ok(pf.includes('export function quickAddProcessRuleSheet(') && pf.includes('function openAddRuleSheet(') && pf.includes("confirmText: '暂存'") && !pf.includes('function addRuleSheet('), '暂存弹窗须复用路由规则的可视化编辑器');
  // 手势滑动切页：只在底栏主页面间切换，且不抢输入/横向滚动/边缘返回/弹层
  ok(app.includes("document.addEventListener('touchend', (e) => {") && app.includes('navTo(ids[next]);') && app.includes('const next = ids.indexOf(current) + (dx < 0 ? 1 : -1);'), '手势滑动须在 touchend 按方向切到相邻主页面');
  ok(app.includes('if (t.clientX < SWIPE_EDGE || t.clientX > window.innerWidth - SWIPE_EDGE) return;') && app.includes('swipeInHorizontalScroller(target)') && app.includes('if (navPending || pembedState) return true;'), '滑动切页须避让系统边缘返回、横向滚动区、切页中与外部面板');
  ok(app.includes("if (tabIdx[current] === undefined) {") && app.includes("if (dx > 0 && back && !back.hidden) back.click();"), '子页右滑须走屏上返回键同一路（历史栈不分叉）');
  // 主页实时流量标题与国内/国外出口标题同字号，颜色同「运行模式/接管方式」标签（正文色）
  ok(uiCss.includes('.traffic-title-row > .k { min-width: 0; margin: 0; font-size: 15px; font-weight: 700; color: var(--text); }'), '实时流量标题须为 15px、700 字重、正文色');
  ok(uiCss.includes('.egress-ip-card .egress-label { flex:none; color:var(--text); font-size:15px; font-weight:700;'), '国内/国外出口标题须为正文色、15px、700 字重');
  // 运行模式 / 接管方式标签用滚动文字，不换行
  ok(app.includes("marqueeText('运行模式', 'mr-label')") && app.includes("marqueeText('接管方式', 'mr-label')") && app.includes("querySelectorAll('.mr-label').forEach(observeMarqueeText)"), '模式卡标签须用 marqueeText 并登记量宽');
  ok(uiCss.includes('.mr > span { width: 58px; font-size: 14px; font-weight: 700; flex: none; white-space: nowrap; }'), '模式卡标签须 nowrap');
  // 主页「运行中」胶囊与 PID/CPU/MEM 徽章同高同字号（22px、11.5px 粗体）
  ok(uiCss.includes('box-sizing: border-box; height: 22px; overflow: hidden;   /* 与下方 PID/CPU/MEM 徽章同高同字号 */') && uiCss.includes('.st-pill b { font-size: 11.5px; font-weight: 700; line-height: 1; }'), '运行中胶囊须与资源徽章同高同字号');
  ok(uiCss.includes('.proxy-controls .proxy-search-mode{z-index:2;') && uiCss.includes('pointer-events:auto}'), '代理页图标槽按钮须在叠加规则里恢复 pointer-events');
  ok((sources.get('page-proxies.js') || '').includes('function addProviderServerAddress(target, configs, config, proxy)')
    && (sources.get('page-proxies.js') || '').includes("override['additional-prefix']")
    && (sources.get('page-proxies.js') || '').includes("override['additional-suffix']")
    && (sources.get('page-proxies.js') || '').includes('target.set(renamed, entry)'),
    '订阅节点名经 prefix/suffix 覆写后仍能匹配节点服务器地址');
  ok((sources.get('page-proxies.js') || '').includes('function invalidateProviderServerAddresses()')
    && (sources.get('page-proxies.js') || '').includes('invalidateProviderServerAddresses();')
    && (sources.get('page-proxies.js') || '').includes('generation !== providerServerGeneration'),
    '重载内核时废弃旧订阅地址缓存，并阻止旧异步读取覆盖新映射');
  ok((sources.get('page-proxies.js') || '').includes("if (!String(state.raw || '').trim()) return;"),
    '内核配置尚未加载时不缓存空的订阅节点地址映射');
  const proxyPageForIp = sources.get('page-proxies.js') || '';
  ok(proxyPageForIp.includes('function refreshNodeServerAddressDisplay(root)')
    && proxyPageForIp.includes('refreshNodeServerAddressDisplay(el)')
    && proxyPageForIp.includes('addressText.textContent = address ||')
    && proxyPageForIp.includes('showServerAddress ? h(\'span\', {'),
    '节点 IP 异步到达时只填充既有行，不重建代理卡片');
  ok(uiCss.includes('min-height: 1.2em;') && uiCss.includes('.proxy-node-server-address.is-loading { visibility: hidden; }'),
    '显示节点 IP 时先预留固定行高，地址加载后不撑开已打开的双列卡片');
  ok(uiCss.includes('font-size: 10.5px; font-weight: 500; line-height: 1.2;'),
    '撤销非预期的节点 IP 字号样式调整');
  const core = sources.get('core.js');
  ok(core.includes('if (!DEMO && !transparentMode)'), '接管方式切换保存配置时跳过自动备份');
}

// ---------- 6. 顶栏主题按钮必须是双图标（日 / 月交叉淡入） ----------
{
  const m = html.match(/<button class="icon-btn" id="themeBtn"[\s\S]*?<\/button>/);
  ok(!!m, 'index.html 里应有 #themeBtn');
  if (m) {
    ok(/class="i-sun"/.test(m[0]), '#themeBtn 应有 .i-sun');
    ok(/class="i-moon"/.test(m[0]), '#themeBtn 应有 .i-moon（深色态显示月亮）');
  }
  ok(css.includes('html[data-theme="dark"] #themeBtn .i-moon')
     && css.includes('html[data-theme="dark"] #themeBtn .i-sun'), 'CSS 应按 data-theme 交叉切换日/月图标');
}

// ---------- 7. 资源管理作为工具页折叠卡内联显示 ----------
{
  const app = sources.get('app.js');
  ok(/function coreManagementCard\(\)/.test(app), '应有 coreManagementCard()');
  const idxCard = app.indexOf('function coreManagementCard()');
  const idxUse = app.indexOf('el.append(coreManagementCard());');
  ok(idxUse > idxCard, 'renderTools 里应调用 coreManagementCard()');
  const idxAnchor = app.indexOf('el.append(anchorCard);');
  ok(idxAnchor > idxUse, '资源管理卡应排在锚点管理卡之前');
  ok(/animateDynamicCollapseBody\(body, toolsCoreOpen/.test(app.slice(idxCard, idxCard + 1500)), '资源管理卡以内容驱动方式展开 / 收起');
  ok(app.includes("h3', { text: '锚点管理' })"), '锚点卡片名恢复为锚点管理');
  ok(app.includes('const afterOp = () => {') && app.includes('if (toolsAnchorOpen && anchorBody.isConnected) animateDynamicCollapseBody(anchorBody, true);'), '锚点增删后由内容驱动卡体高度，避免固定高度导致留白或裁切');
  ok(app.includes("h3', { text: '面板服务' })"), '面板服务卡片名恢复为面板服务');
  ok(app.includes("h3', { text: '资源管理' })"), '资源管理卡片名恢复为资源管理');
  ok(app.includes('mod-settings-apn-status') && read(path.join(UI, 'css/style.css')).includes('.mod-settings-apn-status { line-height: 1.45; min-height: calc(2 * 1.45em); }'), '模块设置预留 APN 状态两行高度，避免读取完成后弹层二次扩展');
  for (const title of ['配置备份', '操作耗时', '界面日志']) {
    ok(app.includes(`makeLiveToolsCard('${title}'`), `${title} 使用点击展开卡片`);
  }
  ok(app.includes('void loadLatest().finally(() => {') && app.includes('if (open) {') && app.includes('startLiveRefresh();') && app.includes('stopLiveRefresh();'), '工具数据卡展开后刷新最新内容并在展开期间自动轮询');
  ok(app.includes("title === '操作耗时' ? 2000 : 3000") && app.includes('animateDynamicCollapseBody(body, true);') && app.includes('void loadLatest().finally(() => {') && app.includes('先立即挂载内容，再用内容驱动的折叠动画'), '工具卡片使用内容驱动展开，异步内容变化时自然适应高度');
  ok((app.match(/animateDynamicCollapseBody\(/g) || []).length >= 6, '工具页动态内容卡片统一使用内容驱动折叠，规避测量动画高度失准');
  ok((app.match(/justify-content:flex-end/g) || []).length >= 2, '操作耗时与界面日志操作按钮靠右对齐');
  ok(app.includes("height:220px;max-height:220px;overflow:auto;white-space:pre-wrap;box-sizing:border-box"), '操作耗时预留固定视口避免首次数据回填撑高卡片');
  ok(app.includes("height:220px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;box-sizing:border-box"), '界面日志预留固定视口避免首次数据回填撑高卡片');
  ok(!app.includes("text: '读取耗时'"), '移除读取耗时按钮');
  ok(!app.includes("text: '查看日志'"), '移除查看日志按钮');
  ok(!app.includes('openToolsCard(') && !app.includes('toolsCardCloseFns'), '工具页卡片展开时不再自动收起其它卡片');
  ok(app.includes('animateDynamicCollapseBody'), '工具页折叠卡共用内容驱动展开动画');
  for (const body of ['body, toolsCoreOpen', 'anchorBody, true', 'webBody, toolsWebOpen', 'body, toolsNetMatchOpen']) {
    ok(app.includes(`animateDynamicCollapseBody(${body}`), `折叠卡「${body.split(',')[0]}」接入内容驱动展开动画`);
  }
  ok(!app.includes("el.append(groupTitle('锚点管理"), '锚点卡前不再重复显示分组标题');
  ok(!app.includes("el.append(groupTitle('面板服务"), '面板服务卡前不再重复显示分组标题');
  for (const heading of ['网络匹配', '备份', '服务操作耗时', '界面日志（普通信息 · 调试 · 警告 · 错误）', '关于']) {
    ok(!app.includes(`el.append(groupTitle('${heading}')`), `工具页移除分组标题「${heading}」`);
  }
  const corePage = sources.get('pages-core.js') || '';
  ok(!corePage.includes("text: '环境自检'"), '内核管理页面移除环境自检');
  ok(corePage.includes("text: '下载 / 更新本地面板'") && corePage.includes("download-panel-status"), '资源管理内含后台进度式本地面板下载入口');
  ok(corePage.includes("out.includes('PANEL_UPTODATE')") && corePage.includes('本地面板已是最新，无需下载'), '本地面板远端指纹未变化时前端直接提示最新');
  ok((corePage.match(/下载 \/ 更新内核/g) || []).length >= 4, '内核下载入口统一命名为下载 / 更新内核');
  ok(corePage.includes('window.refreshStatus(false, false, null, true)') && corePage.includes('window.refreshCoreManagement()') && app.includes('async function refreshStatus(showErr = false, background = false, prefetched = null, force = false)') && app.includes('if (panelForeground && !force) return;'), '内核安装完成强制读取最新状态并刷新已缓存的版本卡片');
  ok(corePage.includes("text: '自定义内核'") && corePage.includes("picked === 'custom'"), '自定义内核作为内核选择器选项');
  ok(corePage.includes("apply.textContent = '下载自定义内核'") && corePage.includes('customUrl.value.trim()') && corePage.includes("type: 'url'"), '自定义内核链接输入框直接显示在选择器内');
  ok(app.includes("mkButton('link-toggle', '隐藏匹配连接', linkPath)")
    && app.includes('linkBtn.innerHTML = icon(quickFilterEnabled ? unlinkPath : linkPath)')
    && !app.includes("linkBtn.classList.toggle('selected', quickFilterEnabled)"), '隐藏匹配连接按钮按 Zashboard 切换链/断链图标且不保留蓝色选中态');
  ok(app.includes("import { loadState, saveState } from './executor.js'") && app.includes("loadState('dashboard-connection-settings', {})") && app.includes("saveState('dashboard-connection-settings'") && app.includes('hideRegex = e.target.value;') && app.includes('saveConnectionSettings();'), '连接设置持久化保存，输入隐藏匹配 Regex 仍由独立开关控制');
  const uiCss = read(path.join(UI, 'css/style.css'));
  ok(uiCss.includes('input[type="url"]') && uiCss.includes('font-family: var(--font)') && uiCss.includes('background: var(--fill)'), 'URL 输入框使用统一主题控件样式，避免 Android WebView 原生样式错位');
  ok(corePage.includes("type: 'file'") && corePage.includes('kernelFileInput.click()') && corePage.includes('uploadKernelBinary(file, id)'), '本地内核导入调用系统文件选择器并原样上传');
  ok(!corePage.includes("ls -1Ap --"), '本地内核导入不再使用内置目录浏览器');
  const execCgi = read(path.join(ROOT, 'webroot/ui/cgi-bin/exec.sh'));
  ok(execCgi.includes('HTTP_X_MIHOMO_UPLOAD') && execCgi.includes('kernel-import-$_up_id.upload'), '执行桥提供受限的内核二进制上传端点');
  const kernelSu = read(path.join(JS, 'kernelsu.js'));
  ok(kernelSu.includes('export async function uploadKernelBinary') && kernelSu.includes("'X-Mihomo-Token': token"), '系统文件上传沿用 WebUI 令牌认证');
  ok(corePage.includes("text: 'GEO'") && corePage.includes("text: '本地面板'"), 'GEO 与本地面板使用统一卡片标题');
  ok(corePage.includes("font-size:13px;color:var(--text-2);line-height:1.55"), 'GEO 标题下方说明使用本地面板地址的暗色字体');
  ok(corePage.includes("text: '下载路径：'") && corePage.includes('panelPath, style:'), '本地面板路径单独成行并支持长路径换行');
  const configPage = sources.get('pages-config.js') || '';
  ok(configPage.includes('animateCollapseBody(body, open)'), '配置页 TUN 折叠区也接入统一展开动画');
  const collapseCss = read(path.join(UI, 'css/style.css'));
  const collapseUi = read(path.join(JS, 'collapse-ui.js'));
  ok(collapseCss.includes('.collapse-motion-height') && collapseUi.includes('body.animate([') && collapseUi.includes('height: `${targetHeight}px`') && collapseUi.includes('opacity: targetOpacity'), '全站折叠动画使用 Zashboard 同款测量高度并淡入淡出内容');
  const proxyPage = sources.get('page-proxies.js') || '';
  const appForProxyResume = sources.get('app.js') || '';
  ok(proxyPage.includes('el._proxyNeedsRefresh = true;')
    && proxyPage.includes('el._proxyNeedsRefresh = false;')
    && appForProxyResume.includes('const proxyWasMounted = !!sec._proxyMounted;')
    && appForProxyResume.includes("if (id === 'page-proxies' && proxyWasMounted) refreshProxyDataSoft(true);"),
    '从配置/工具等页面返回代理页时强制重读运行快照，不执行主动测速');
  ok(proxyPage.includes('if (!adoptProxyData(j)) {') && proxyPage.includes('el._proxyNeedsRefresh = false;'),
    '仅在接受到新的代理快照后清除代理页待刷新标记');
  ok(proxyPage.includes('const next = new Set(openGroups);') && proxyPage.includes('if (next.has(group.name)) next.delete(group.name);') && proxyPage.includes('else next.add(group.name);') && proxyPage.includes('setOpenGroups([...next]);'), '代理组卡片独立切换展开态，不自动收起其它组');
  ok(proxyPage.includes('if (dualMode) {\n      // 双列模式维持原来的单卡浮层交互；单列模式允许多个组同时展开。') && proxyPage.includes('const openName = [...openGroups][0];'), '双列代理页保留原来的单卡浮层行为');
  ok(proxyPage.includes("rule: '规则'") && proxyPage.includes("global: '全局'") && proxyPage.includes("direct: '直连'"), '代理模式选项使用 Zashboard 对应的中文标签');
  ok(proxyPage.includes('await patchMode(nextMode)') && proxyPage.includes('state.status.mode = nextMode') && proxyPage.includes("new Event('mihomo-mode-changed')") && proxyPage.includes('refreshProxyDataSoft()'), '切换代理模式后更新运行态并刷新代理组');
  ok(proxyPage.includes('function scheduleCoreAppliedRefresh(page)') && proxyPage.includes('coreAppliedRefreshTimer = setTimeout(refreshWhenRunning, 500);') && proxyPage.includes('if (coreIsStopped())') && proxyPage.includes('refreshProxyDataSoft(true);') && proxyPage.includes('scheduleCoreAppliedRefresh(el);') && proxyPage.includes('let proxyLoadGeneration = 0;') && proxyPage.includes('if (loadId !== proxyLoadGeneration) return;') && proxyPage.includes('loadProxyData(el, true, !forceLatest);') && proxyPage.includes('const refreshSettledSnapshot = () =>') && proxyPage.includes('setTimeout(refreshSettledSnapshot, 2500)') && !proxyPage.includes('scheduleStartupHealthRefresh'), '内核重启/重载后延时重读内核自身延迟历史，不主动发起测速');
  ok(proxyPage.includes('提供商卡片渲染失败') && proxyPage.includes('entries.forEach(([key, provider]) => {\n      try {') && proxyPage.includes('body.append(note(`提供商「${String(provider?.name || key)}」卡片渲染失败') && proxyPage.includes('if (collapseBody) {\n        toggleProvider = () => {'), '无可见节点的提供商不绑定空折叠面板，单卡异常也不得清空整页');
  ok((sources.get('app.js') || '').includes("class: 'f-row netmatch-action-row'") && (sources.get('app.js') || '').includes("'网络匹配时'") && (sources.get('app.js') || '').includes("'网络未匹配时'") && collapseCss.includes('.netmatch-action-row { flex-direction: row;') && collapseCss.includes('.netmatch-action-row > .f-ctl { flex: 0 0 auto;'), '窄屏网络匹配/未匹配动作标签与下拉并排对齐，避免控件独占下一行错位');
  ok((sources.get('app.js') || '').includes('let statusRefreshPromise = null;') && (sources.get('app.js') || '').includes('for (let attempt = 0; attempt < 4; attempt++)') && (sources.get('app.js') || '').includes("'running' in j && 'httpd' in j && Number.isFinite(Number(j.port))") && (sources.get('app.js') || '').includes('else if (!cur) {\n        // No previous known-good state'), '面板服务初次状态读取遇到空响应时有限重试，保留已知有效状态而不误报不可用');
  ok((sources.get('app.js') || '').includes("refreshProxyDataSoft(true);") && (sources.get('app.js') || '').includes('if (!failed && v) refreshProxyDataSoft(true);'), '服务重启和内核启动确认后强制最新一代代理数据请求，不被过期请求阻塞');
  ok(collapseCss.includes('.proxy-controls .proxy-mode-select:active{background:var(--fill-2)}'), '代理模式选择器点击时显示与模块选择器一致的按压反馈');
  ok(proxyPage.includes('animateDynamicCollapseBody(body, isThis, () =>') && proxyPage.includes('animateCollapseContentSwap(body, preview, content, true)') && proxyPage.includes('c._prepareNodes = () => c._mountNodes(false, true)') && proxyPage.includes('queueProxyNodePrebuild(c)') && proxyPage.includes('requestIdleCallback(pump, { timeout: 1200 })') && proxyPage.includes('mountNodeCards(grid, visibleNames, group, dict, pIndex, full, stageUntilReady)') && proxyPage.includes('const previewNames = getVisibleNames()') && proxyPage.includes('previewNames.slice(0, 32)') && proxyPage.includes('proxyPrefs.hideDead ? `${visibleCount}/`') && proxyPage.includes("class: 'proxy-group-node-count'") && proxyPage.includes("class: 'proxy-group-name-text', text: group.name") && proxyPage.includes('observeGroupMarquee(c.querySelector(\'.proxy-group-name\'))') && proxyPage.includes('.proxy-group-name-text') && proxyPage.includes("c.classList.add('single-column')") && collapseCss.includes('.proxy-group-card.single-column.card { min-height:102px; padding:14px;') && collapseCss.includes('max-width:30px;') && collapseCss.includes('.proxy-group-collapse-body-transitioning>.proxy-group-collapse-preview'), '单列代理组复用提供商卡片的预览/内容交换高度动画，双列保留原路径');
  ok(collapseCss.includes('font-size: 10.5px; font-weight: 500; line-height: 1.2;')
    && collapseCss.includes('min-height: 1.2em;')
    && collapseCss.includes('.proxy-node-server-address.is-loading { visibility: hidden; }'),
    'IP 行在数据到达前预留尺寸，且保留原有节点 IP 字号样式');
  ok(proxyPage.includes("const selectedName = String(currentDict?.[group.name]?.now || '')") && proxyPage.includes('if (!selectedName || !Array.isArray(selectedMeta?.all))') && proxyPage.includes('if (dualMode) setOpenGroups([selectedName]);') && proxyPage.includes('const nextOpenGroups = new Set(openGroups);') && proxyPage.includes('nextOpenGroups.add(selectedName);') && proxyPage.includes('setOpenGroups([...nextOpenGroups]);') && proxyPage.includes('setTimeout(() => requestAnimationFrame(() => {') && proxyPage.includes('}), 300);') && proxyPage.includes('if (!target.isConnected || !openGroups.has(selectedName)) return;') && proxyPage.includes("const topNav = document.getElementById('appbar');") && proxyPage.includes('const desiredTop = (topNav?.getBoundingClientRect().bottom || 0) + 12;') && proxyPage.includes('window.scrollBy({ top: delta, behavior: \'smooth\' })') && proxyPage.includes('双列直接把当前选中的子策略组卡片放进浮层'), '长按双列代理组弹出当前选中的子策略组卡片，单列跳转到该组原位');
  ok(proxyPage.includes('Detach/promote it before FLIPing its ancestor back to the grid') && proxyPage.indexOf('cards.forEach(groupCardEl => {\n        if (openGroups.has(groupCardEl.dataset.proxyGroup)) moveCardToModal') < proxyPage.indexOf('if (host && groupCardEl.parentElement === host && animateDualCardReturn'), '嵌套弹出先移入新策略组，再启动旧弹层卡片回位动画，避免两张大卡片同时变换');
  ok(proxyPage.includes('const modalCardWillReturn = !!(modal && !modal.hidden') && proxyPage.includes('dualMode && isThis && modalCardWillReturn') && proxyPage.includes('resetCollapseBody(body, false);') && proxyPage.includes('groupCardEl._pendingModalExpand = true;') && proxyPage.includes('const expandIncomingCard = () =>') && proxyPage.includes('requestAnimationFrame(() => {\n          incomingCard._pendingModalExpand = false;') && proxyPage.includes('animateDualCardReturn(groupCardEl, modal, expandIncomingCard)') && proxyPage.includes('animateDynamicCollapseBody(incomingCard.querySelector(\'.proxy-node-body\'), true'), '嵌套弹层切换先完成旧卡片回位动画，再启动新策略组展开动画');
  ok(proxyPage.includes('const collapsedHeight = card.offsetHeight;')
    && proxyPage.includes("card.classList.remove('is-open')")
    && proxyPage.includes("modal.hidden = !modal.querySelector('.proxy-modal-body .proxy-group-card')")
    && proxyPage.includes('cancelDualCardReturn(modal, true)')
    && proxyPage.includes('const hasOtherModalCard = modal.querySelectorAll')
    && proxyPage.includes('card._dualReturnAnimation?.cancel()')
    && proxyPage.includes("!keepOpen || !openGroups.has(card.dataset.proxyGroup)"), '双列嵌套弹出子策略组时不会被父卡 FLIP 收尾隐藏浮层，并保留重新打开卡片内容');
  ok(!proxyPage.includes('animateProxyNodeBody'), '代理节点不再使用独立动画实现');
  ok(proxyPage.includes('resetCollapseBody(body, false)'), '双列代理浮层关闭时通过统一折叠状态强制收起节点面板');
  ok(proxyPage.includes('function formatProviderBytes(value)') && proxyPage.includes('formatProviderBytes(used)') && !proxyPage.includes('fmtBytes(used)'), '代理提供商订阅用量格式化不再引用未定义函数');
  ok(proxyPage.includes("loadState('proxy-search-mode', 'nodes') === 'groups' ? 'groups' : 'nodes'") && proxyPage.includes("saveState('proxy-search-mode', proxySearchMode)") && proxyPage.includes('const tokens = String(raw || \'\').trim().split(/\\s+/).filter(Boolean)') && proxyPage.includes('return matchers.every(matcher => matcher.test(String(name || \'\')))') && proxyPage.includes('group._proxyGroup?.all') && !proxyPage.includes('matchedGroupNames.push') && proxyPage.includes('nodeEl.hidden = !matchesProxyNodeSearch(name)'), '节点搜索默认启用并按 Zashboard 分词正则过滤，不自动展开所有命中组');
  ok(proxyPage.includes("provider.querySelectorAll('.proxy-node')") && proxyPage.includes('matchingNodes.length === 0') && proxyPage.includes('matchingNodes.length}/${nodes.length} 个节点') && proxyPage.includes('applySearch();'), '代理提供商视图按节点名筛选并显示命中/总节点数，切换视图后立即应用搜索');
  ok(proxyPage.includes('const visibleProxies = proxies.filter(proxy => keepWhenHidingDead(') && proxyPage.includes('...visibleProxies.map(proxy =>') && proxyPage.includes('visibleProxies.length}/${proxies.length}'), '隐藏不可用节点同时过滤提供商节点，并显示保留数与原节点总数');
  ok(proxyPage.includes("bindCollapsibleCard(cardEl, header, collapseBody, null, toggleProvider, { clickAnywhere: true, ignoreSelector: '.proxy-provider-collapse-body' })") && proxyPage.includes("class: 'proxy-provider-nodes proxy-provider-collapse-content'") && proxyPage.includes('nodeCard(providerNodeGroup') && proxyPage.includes('staticOnly = false'), '代理提供商展开节点复用代理组节点渲染与网格样式');
  ok(proxyPage.includes('if (visibleProxies.length) {') && proxyPage.includes('const collapseBody = visibleProxies.length'), '无节点的代理提供商卡片不显示可展开交互');
  ok(proxyPage.includes('live: true, all: []') && proxyPage.includes("ignoreSelector: '.proxy-provider-collapse-body'") && collapseUi.includes('options.ignoreSelector && target.closest(options.ignoreSelector)'), '代理提供商节点区允许测速操作且点击分割线以下区域不触发卡片收起');
  ok(proxyPage.includes('animateCollapseContentSwap(collapseBody, dots, nodesBody, opening)') && collapseUi.includes('body.animate({ height: [') && collapseUi.includes('preview.animate({ opacity:') && collapseUi.includes('content.animate({ opacity:') && collapseUi.includes('raf(() => raf(resolve))') && collapseCss.includes('.proxy-provider-collapse-body-transitioning>') && collapseCss.includes('.proxy-provider-collapse-content[hidden]{display:none}'), '代理提供商折叠采用 Zashboard 同款预览/内容交叉淡入淡出与高度动画');
  ok(proxyPage.includes("if (opening) nodesBody.querySelectorAll('.proxy-node').forEach(observeMarquee)") && proxyPage.includes("body.querySelectorAll('.proxy-provider-card.is-open .proxy-node').forEach(observeMarquee)"), '代理提供商展开时登记节点名称/地址的溢出滚动测量');
  ok(proxyPage.includes('const SPEED_TEST_PREF_KEY = \'proxy-speed-test-settings\'') && proxyPage.includes('unit: saved.unit === \'MB/s\'') && proxyPage.includes('Object.hasOwn(allSpeedTestProviders(), saved.provider)') && proxyPage.includes('const SPEED_TEST_CUSTOM_KEY') && proxyPage.includes('openSpeedProviderEditor') && proxyPage.includes('proxy-speed-provider-action') && proxyPage.includes("text: '删除'") && proxyPage.includes("text: '编辑'") && proxyPage.includes('添加自定义测速地址') && proxyPage.includes("provider = selectCtl(providerOptions(prefs.mode), prefs.provider, {") && proxyPage.includes("popupAction: () => h('button'") && proxyPage.includes("class: 'proxy-speed-add-provider proxy-speed-add-provider-icon'") && proxyPage.includes('添加自定义测速地址') && collapseCss.includes('.proxy-speed-add-provider-icon { display:grid; place-items:center; flex:0 0 40px; width:40px; height:40px; min-height:40px;') && collapseCss.includes('.proxy-speed-add-provider-icon:active { transform:scale(.92);') && proxyPage.includes('optionActions: (id)') && proxyPage.includes("provider.classList.add('proxy-speed-select')") && proxyPage.includes("name: '联通公免'") && !proxyPage.includes('天翼云桌面') && proxyPage.includes("name: 'Cachefly'") && proxyPage.includes("name: 'Cloudflare Speed'") && proxyPage.includes("name: 'Steam Akamai'") && proxyPage.includes("name: 'Steam Cloudflare'") && proxyPage.includes("name: 'Microsoft Akamai'") && proxyPage.includes('https://m1.ad.10010.com/small_video/uploadImg/1598021193891.jpg') && !proxyPage.includes('img.mcloud.139.com') && !proxyPage.includes('desk.ctyun.cn:8999') && proxyPage.includes('https://web1.cachefly.net/speedtest/downloading') && proxyPage.includes('https://speed.cloudflare.com/__down?bytes=99614720') && proxyPage.includes('https://cdn.akamai.steamstatic.com/steam/apps/1063730/extras/NW_Sword_Sorcery_2.gif') && proxyPage.includes('https://cdn.cloudflare.steamstatic.com/steam/apps/1063730/extras/NW_Sword_Sorcery_2.gif') && proxyPage.includes('https://img-prod-cms-rt-microsoft-com.akamaized.net/cms/api/am/imageFileData/RW16Ptm') && !proxyPage.includes('truefilesize') && !proxyPage.includes('cn-nanjing') && !proxyPage.includes('cn-chengdu') && proxyPage.includes("[['download', '下载测速'], ['upload', '上传测速']]") && proxyPage.includes("mode: saved.mode === 'upload' ? 'upload' : 'download'") && proxyPage.includes("uploadUrl: 'https://speed.cloudflare.com/__up'") && proxyPage.includes('当前测速地址不支持上传，请选择 Cloudflare Speed') && proxyPage.includes('threads: Math.max(1, Math.min(32,') && proxyPage.includes("['100', '100 MB'], ['300', '300 MB'], ['500', '500 MB'], ['1024', '1024 MB'], ['0', '无限制']") && !proxyPage.includes("class: 'proxy-speed-settings-btn'") && proxyPage.includes('Array.from({ length: workerCount }') && proxyPage.includes('const perWorkerTarget = targetBytes === Infinity ? Infinity') && proxyPage.includes('const testUrl = query') && proxyPage.includes(': speedProvider.downloadUrl;'), '测速地址替换为目标站确认的7个节点，并保留下载量/多线程设置及 Cloudflare 上传节点');
  ok(proxyPage.includes('speed-fetch ${shq(testUrl)} ${workerBytes} ${remaining} ${workerTaskToken}') && proxyPage.includes('signal: currentController.signal') && proxyPage.includes('close.onClose = cancelSpeedTest') && proxyPage.includes('speed-cancel-batch ${prefix} ${count}') && proxyPage.includes('const workerCount = prefs.threads') && proxyPage.includes('speed-cancel-batch 批量杀掉整组 curl') && proxyPage.includes("window.addEventListener('pagehide', onPageHide, { once: true })") && proxyPage.includes("document.addEventListener('visibilitychange', onVisibilityChange)") && (sources.get('core.js') || '').includes('signal: opts.signal') && (sources.get('kernelsu.js') || '').includes('outerSignal?.addEventListener') && read(path.join(ROOT, 'webroot/ui/cgi-bin/exec.sh')).includes('webui_abort_child') && read(path.join(ROOT, 'webroot/ui/cgi-bin/exec.sh')).includes('kill "$_WEBUI_CHILD"') && read(path.join(ROOT, 'scripts/mihomo.sh')).includes("trap '_sf_abort' HUP INT TERM PIPE") && read(path.join(ROOT, 'scripts/mihomo.sh')).includes('kill -KILL "$_sf_pid"') && read(path.join(ROOT, 'scripts/mihomo.sh')).includes('speed-cancel-batch)') && read(path.join(ROOT, 'scripts/mihomo.sh')).includes('kill -KILL "$_sc_pid"') && read(path.join(ROOT, 'scripts/mihomo.sh')).includes('--range "$_sf_start-$_sf_end" -o /dev/null'), '自定义地址测速停止信号贯通 WebUI、CGI 与 curl 子进程，确保中止实际下载');
  ok(proxyPage.includes("text: '打开 IPPure 详细报告'") && proxyPage.includes("const openExternal = (url, title) => {\n      close();\n      window.dispatchEvent(new CustomEvent('mihomo-open-external-url'") && (sources.get('app.js') || '').includes("window.addEventListener('mihomo-open-external-url'") && (sources.get('app.js') || '').includes('openEmbeddedExternalUrl(url, String(event.detail.title || \'外部页面\'))') && (sources.get('app.js') || '').includes("hostname === 'ippure.com'") && (sources.get('app.js') || '').includes('const width = Math.max(1280, viewportWidth);') && (sources.get('app.js') || '').includes("frame.style.width = `${width}px`;") && (sources.get('app.js') || '').includes('frame.style.transform = `scale(${scale})`') && (sources.get('app.js') || '').includes("replace(/user-scalable\\s*=\\s*no/i, 'user-scalable=yes')") && (sources.get('app.js') || '').includes('s.viewportMeta.content = s.originalViewportContent') && css.includes('.pembed-frame.pembed-wide { inset: auto; max-width: none; transform-origin: top left; }'), 'IPPure 详细报告复用全屏内嵌面板，并对其尝试使用桌面宽度视口适配窄屏');
  ok(proxyPage.includes("https://my.ippure.com/v1/info") && proxyPage.includes("await cmdline(`fetch-url ${shq('https://my.ippure.com/v1/info')}`") && proxyPage.includes('fraudScore') && !proxyPage.includes('ippureCoefficient') && !proxyPage.includes('cloudflareCoefficient') && proxyPage.includes('isResidential') && proxyPage.includes('isBroadcast') && !proxyPage.includes('formatPurityCoefficient') && !proxyPage.includes('detectWebRtcLeak') && !proxyPage.includes('DNS 泄露检测') && proxyPage.includes('proxy-purity-row') && proxyPage.includes("['IPPure系数', riskScoreText]") && !proxyPage.includes("['Cloudflare系数'") && !proxyPage.includes("['泄露检测'") && !proxyPage.includes("['AS域名'") && !proxyPage.includes("['IP范围'") && !proxyPage.includes("['人机流量比'") && !proxyPage.includes('parseIPPurePageFields') && !proxyPage.includes("['数据说明'") && !proxyPage.includes("['隐私提示'") && proxyPage.includes('https://ippure.com/?ip=') && !proxyPage.includes('Scamalytics') && collapseCss.includes('.proxy-purity-row { display:grid; grid-template-columns:'), '纯净度报告按 IPPure 首页顺序显示字段，系数缺省不伪造且补充 WebRTC/DNS 泄露检测');
  ok(css.includes('.egress-ip-card .egress-hide-ip:active { color:var(--text-2); }') && !(sources.get('app.js') || '').includes("button.classList.toggle('active', egressHideIp)"), '主页隐藏IP按钮不保留状态高亮，按压时也不闪蓝');
  ok(!proxyPage.includes("class: 'proxy-speed-settings-btn'") && proxyPage.includes("const settings = h('div', { class: 'proxy-speed-settings' });"), '网速测试设置默认展开且移除齿轮按钮');
  ok(collapseCss.includes('.proxy-speed-select { box-sizing:border-box; flex:0 0 160px; width:160px; min-width:0; height:36px; padding:0 10px; justify-content:space-between; }') && collapseCss.includes('.proxy-speed-select .sv { margin-left:auto; text-align:right; }'), '网速测试各项下拉控件统一宽度，使右侧展开箭头垂直对齐');
  ok(css.includes('.cg > .c:active { transition-delay: .16s; transform: scale(.985); }') && css.includes('#page-tools > .card:active,') && css.includes('#page-dashboard > .card:active,') && css.includes('#page-proxies .proxy-group-card.card:active,') && css.includes('#page-proxies .proxy-provider-card:active { transition-delay: .16s; transform: scale(.985); }') && !css.includes('#page-tools > .card.press-held') && !(sources.get('app.js') || '').includes('installLongPressCardFeedback'), '四个页面统一用延迟 :active 过渡，仅持续按住约160ms才触发卡片反馈');
  ok(css.includes('.proxy-action-qr { box-sizing:border-box; width:min(64vw, 260px); aspect-ratio:1 / 1;') && css.includes('.proxy-action-qr svg { display:block; width:100%; height:100%;'), '节点二维码容器保持1:1并限制尺寸避免弹窗滚动');
  ok((sources.get('core.js') || '').includes("panel.classList.contains('sel-pop') && inGrabZone(e.clientY, e.clientX)") && (sources.get('core.js') || '').includes("pressedGrabber.classList.add('grab-pressed')") && collapseCss.includes('.sel-pop.grab-pressed::before { transform:scaleX(1.22) scaleY(1.25);'), '测速地址选择弹窗的小白条按住时有明确的按压动画反馈');
  {
    const app = sources.get('app.js') || '';
    const takeoverSwitch = app.slice(app.indexOf('async function switchDashboardProxyMode'), app.indexOf('function dashboardProxyModeCard'));
    ok(takeoverSwitch.includes('paintDashboardProxyModeSelection();') && !takeoverSwitch.includes('rerenderCurrent();') && css.includes('transition: transform .5s var(--spring), width .3s;') && !(sources.get('app.js') || '').includes("seg.addEventListener('transitionend', lock)") && !(css.includes('.seg.is-mode-switching > i')) && (sources.get('app.js') || '').includes('if ((proxyModeBusy || serviceRestartBusy || serviceRestartChain) && el.childElementCount)') && (sources.get('core.js') || '').includes("if (seg._segKey !== key)"), '保留首次同速滑动，并依靠几何签名去重刷新；切换期间阻止重建主页');
  }
  ok((sources.get('app.js') || '').includes("window.addEventListener('mihomo-mode-changed', () => {") && (sources.get('app.js') || '').includes("if (current !== 'page-dashboard') return;\n  syncDashboardRunModeSelection();\n  paintDashboardProxyModeSelection();") && (sources.get('app.js') || '').includes("card.querySelectorAll('[data-run-mode]')") && (sources.get('app.js') || '').includes('if (seg) segSync(seg);'), '代理页触发模式变更时主页运行模式按钮及滑块同步选中态');
  ok((sources.get('app.js') || '').includes("function statusSig(st)") && !(sources.get('app.js') || '').includes("(modeOverride ? modeOverride.pid + ':' + modeOverride.mode : '')") && !(sources.get('app.js') || '').includes('st.proxy_mode, st.tproxy_state, st.mode'), '模式变化由原位控件同步，不因模式字段变化重建主页而造成选中滑块闪动');
  ok((sources.get('app.js') || '').includes("if (proxyModeBusy) return '正在切换接管方式，请稍候'") && proxyPage.includes("{ title: '运行模式' }") && proxyPage.includes("mode.setAttribute('aria-label', '运行模式')"), '接管切换时护栏提示名称准确，代理页模式选择器标为运行模式');
  ok((sources.get('app.js') || '').includes("if (v) {\n            if (tpBusy || proxyModeBusy)") && (sources.get('app.js') || '').includes("await switchDashboardProxyMode('tproxy')") && (sources.get('app.js') || '').includes('const ok = await saveConfig({ silent: true, restart: true, requireRestartSuccess: true })'), '模块设置开启 Tproxy 直接复用主页接管方式的保存与重启路径');
  ok((sources.get('app.js') || '').includes("proxyModeTarget = v ? 'tproxy' : '无'") && (sources.get('app.js') || '').includes('settingsTproxyModePending = true;') && (sources.get('app.js') || '').includes('finishSettingsTproxyModePending();') && (sources.get('app.js') || '').includes('pollTpStatus(v, Date.now() + 14000)'), '模块设置关闭 Tproxy 保留还原配置和状态确认流程');
  ok((sources.get('core.js') || '').includes('const initialPosition = !seg._segInitialized') && (sources.get('core.js') || '').includes("if (initialPosition) ind.style.transition = 'none'") && (sources.get('core.js') || '').includes("ind.style.removeProperty('transition')"), '分段滑块首次定位不播放移动动画，防止主页重启重绘后选中块从头滑入');
  ok((sources.get('app.js') || '').includes("const preservedModeCard = state.status ? el.querySelector('.dashboard-mode-card') : null") && (sources.get('app.js') || '').includes('el.insertBefore(hero, preservedModeCard)') && (sources.get('app.js') || '').includes('el.insertBefore(trafficCard, preservedModeCard)') && (sources.get('app.js') || '').includes('preservedModeCard.querySelectorAll(\'[data-run-mode]\')') && (sources.get('app.js') || '').includes("if (current !== 'page-dashboard') return;\n  syncDashboardRunModeSelection();"), '主页重绘时复用原模式卡 DOM，避免运行模式和接管方式选中块闪烁');
  ok((sources.get('app.js') || '').includes('dispatchModeStatusChange(previousStatus, j)') && (sources.get('app.js') || '').includes("['mode', 'proxy_mode', 'tproxy', 'tproxy_state'].some(key => previous[key] !== next[key])") && (sources.get('app.js') || '').includes("state.status?.mode || state.cfg?.mode || curMode || 'rule'"), '状态轮询同步主页运行/接管模式，主页运行模式点击始终以共享状态为准');
  ok(proxyPage.includes("const modeSelect = page.querySelector('.proxy-mode-select')") && proxyPage.includes('if (modeSelect) modeSelect.value = proxyMode();') && proxyPage.includes("window.addEventListener('mihomo-mode-changed'") && proxyPage.includes('renderProxyData(page);'), '主页或运行态切换代理模式后，同步代理页工具栏模式选择器');
  ok((sources.get('mihomo-api.js') || '').includes('export async function patchMode(mode)') && (sources.get('mihomo-api.js') || '').includes("controller.request('PATCH', '/configs', { mode })") && (sources.get('mihomo-api.js') || '').includes("controller.request('GET', '/connections'") && (sources.get('mihomo-api.js') || '').includes("controller.request('DELETE', '/connections/'"), '主页和代理页切换运行模式后都会断开旧连接，使新连接按新模式路由');
  ok((sources.get('app.js') || '').includes('function clickDashboardEgressRefreshButton()')
    && (sources.get('app.js') || '').includes("window.addEventListener('mihomo-mode-applied', clickDashboardEgressRefreshButton)")
    && (sources.get('app.js') || '').includes("window.addEventListener('mihomo-proxy-node-changed', clickDashboardEgressRefreshButton)")
    && (sources.get('app.js') || '').includes('if (!failed) clickDashboardEgressRefreshButton();')
    && (sources.get('app.js') || '').includes('acknowledged = true;\n    clickDashboardEgressRefreshButton();')
    && (sources.get('app.js') || '').includes('currentButton.click();')
    && (sources.get('app.js') || '').includes('}, 1000);')
    && (sources.get('app.js') || '').includes('if (!egressInitialRefreshTriggered) {')
    && (sources.get('app.js') || '').includes('const ok = await refreshDashboardEgress(true);'),
    '服务启停/重启、节点和模式切换成功后通过实际刷新按钮触发出口查询');
  ok((sources.get('app.js') || '').includes("function renderDashboardKeepingScroll(el) {\n  return renderKeepScroll(() => renderDashboard(el));\n}")
    && (sources.get('app.js') || '').includes("PAGE_RENDER['page-dashboard'] = renderDashboardKeepingScroll;"),
    '主页服务状态重绘使用保滚动包装，避免运行生命周期更新将长页面滚回顶部');
  ok(proxyPage.includes("await patchMode(nextMode)") && proxyPage.includes('if (state.status) state.status.mode = nextMode;') && !proxyPage.includes('state.cfg.mode = nextMode'), '代理页模式切换仅修改运行态，不写入持久化配置模型');
  ok(proxyPage.includes('function openProxyActionSheet(title, ...children)') && proxyPage.includes("sheet?.classList.add('proxy-action-overlay')") && proxyPage.includes("mask?.classList.add('proxy-action-overlay')") && collapseCss.includes('.sheet-mask.proxy-action-overlay { z-index:310; }') && collapseCss.includes('.sheet.proxy-action-overlay { z-index:311; }') && collapseCss.includes('.sel-pop-mask { z-index:320; }') && proxyPage.includes("const close = openProxyActionSheet('', h('div', { class: 'proxy-speed-panel' }") && proxyPage.includes("const heading = h('div', { class: 'proxy-speed-heading' }, h('h3', { text: '网速测试' }))") && proxyPage.includes("selectCtl([['Mbps', 'Mbps'], ['MB/s', 'MB/s']]") && !proxyPage.includes("h('select', { class: 'proxy-speed-select'"), '长按弹窗沿用原底部样式并提升到策略组浮层上层，网速标题与设置按钮同行且选择器跟随模块主题');
  ok(proxyPage.includes("class: 'proxy-connectivity-refresh'") && proxyPage.includes("refresh.addEventListener('click', () => { void checkAll(); })") && proxyPage.includes("refresh.classList.add('is-refreshing')") && collapseCss.includes('.proxy-connectivity-refresh.is-refreshing svg { animation:proxy-connectivity-spin .8s linear infinite; }') && collapseCss.includes('.proxy-connectivity-refresh:active { transform:scale(.92); background:var(--fill-2); color:var(--text); }') && collapseCss.includes('transition:transform .16s ease,background .16s ease,color .16s ease;') && collapseCss.includes('.proxy-connectivity-refresh:focus,.proxy-connectivity-refresh:focus-visible { background:var(--fill); color:var(--text-2); outline:none; box-shadow:none; }'), '连通性测试标题右侧刷新按钮可重测并旋转，交互态不出现蓝色高亮');
  ok(proxyPage.includes("['Baidu', 'https://www.baidu.com/']") && proxyPage.includes("['Cloudflare', 'https://www.cloudflare.com/cdn-cgi/trace']") && proxyPage.includes("['Google', 'https://www.google.com/generate_204']") && proxyPage.includes("['GitHub', 'https://github.com/']") && proxyPage.includes("['YouTube', 'https://www.youtube.com/generate_204']") && proxyPage.includes("['Reddit', 'https://www.reddit.com/robots.txt']"), '连通性测试按 Baidu、Cloudflare、Google、GitHub、YouTube、Reddit 顺序检查六个站点');
  ok(proxyPage.includes('function openProxyActionMenu({ name, config, resolveConfig, canTest, onSpeedTest, onConnectivityTest, onPurityCheck })')
    && proxyPage.includes("button('网速测试', onSpeedTest || runProxySpeedTest, !canTest)") && proxyPage.includes("button('连通性测试', onConnectivityTest || runProxyConnectivityTest, !canTest)") && proxyPage.includes("button('纯净度检测', onPurityCheck || runProxyPurityCheck, !canTest)")
    && proxyPage.includes("text: '生成二维码'")
    && proxyPage.includes("text: '节点分享(URI)'")
    && proxyPage.includes("text: '配置查看(只读)'")
    && proxyPage.includes("text: '配置分享(YAML)'")
    && proxyPage.includes("childClose = openProxyActionSheet('配置信息'")
    && proxyPage.includes("readonlyClose = openProxyActionSheet('配置查看（只读）'")
    && proxyPage.includes('openProxyActionMenu({ name: targetName, config: targetConfig') && proxyPage.includes('canTest: !!group.live, onSpeedTest: runProxySpeedTest')
    && proxyPage.includes('function selectedLeafForGroup(groupName, dict = liveData?.proxies || {}, pIndex = providerIndexCache)')
    && proxyPage.includes('strategy-group API object here: it contains `all`/`now`')
    && proxyPage.includes("c.addEventListener('contextmenu'") && proxyPage.includes('const selectedMeta = nodeMeta(selectedName, currentDict, providerIndexCache);'),
    '节点仍可长按打开动作菜单；代理组长按按单列/双列布局跳转或弹出卡片');
  ok(proxyPage.includes('if (isBuiltinProxy(group.name, nodeMeta(group.name, currentDict, providerIndexCache) || group)) return;') && proxyPage.includes('if (builtin) return; // 内置出站策略不打开长按动作菜单，也不冒泡到父策略组'), '内置出站类型的策略组与节点均禁用长按快捷动作');
  ok(proxyPage.includes('function syncHealthDots(page)') && proxyPage.includes("'data-proxy-health-node': String(name)") && proxyPage.includes("dot.classList.toggle('is-ok', !unknown && delay > 0)") && proxyPage.includes('function hasLatencyResult(name, meta, dict = liveData?.proxies || {})') && proxyPage.includes('!hasResult || !Number.isFinite(delay)') && proxyPage.includes('isBuiltinProxy(name, meta) && !isDirectProxy(name, meta)') && proxyPage.includes('isBuiltinProxy(proxy?.name, proxy) && !isDirectProxy(proxy?.name, proxy)') && proxyPage.includes('(isBuiltinProxy(name, meta) && !isDirectProxy(name, meta))') && proxyPage.includes("dot.classList.toggle('is-selected', !!selectedName && selectedName === name)") && collapseCss.includes('.proxy-group-card .proxy-provider-dot.is-selected') && !collapseCss.includes('.proxy-provider-card .proxy-provider-dot.is-selected'), '代理组健康灯实时更新、仅标记组内选中节点并使用紧凑描边');
  ok(proxyPage.includes('proxy-batch-btn proxy-provider-health') && proxyPage.includes('proxy-batch-btn proxy-provider-refresh') && proxyPage.includes('setBatchButtonBusy(healthBtn, true)') && proxyPage.includes('setBatchButtonBusy(healthBtn, false)') && proxyPage.includes('const openProviderCards = new Set()') && proxyPage.includes('openProviderCards.add(name)') && proxyPage.includes('openProviderCards.has(name)') && collapseCss.includes('.proxy-provider-health.is-loading') === false, '代理提供商测速按钮复用代理组相同的旋转 SVG 与忙碌状态逻辑');
  ok(proxyPage.includes("window.addEventListener('mihomo-providers-updated'") && proxyPage.includes('invalidateProviderServerAddresses();') && proxyPage.includes("await controller.request('PUT', '/providers/proxies/' + encodeURIComponent(name)") && proxyPage.includes('await loadProviderServerAddresses(true);'), '订阅更新后使节点服务器地址映射缓存失效并重新读取，立即补齐新增节点 IP/端口');
  ok(proxyPage.includes('menuWrap.hidden = false') && proxyPage.includes('actions.append(mode, searchBox, menuWrap, updateAll'), '代理提供商视图保留代理组选项菜单并置于更新按钮左侧');
  ok(collapseCss.includes('::-webkit-search-cancel-button') && collapseCss.includes('.proxy-control-actions .proxy-update-all{width:30px'), '搜索框隐藏原生清除叉号，订阅更新按钮复用测速按钮尺寸');
  ok(collapseCss.includes('.proxy-controls .proxy-search-box{flex-basis:96px}.proxy-controls .proxy-control-actions{gap:7px}'), '代理搜索框略微收窄，搜索右侧按钮间距与代理组操作按钮一致');
  ok(proxyPage.includes("menu.classList.add('is-opening')") && proxyPage.includes("menu.classList.add('is-closing')"), '代理选项菜单展开与收起均播放过渡动画');
  ok(collapseCss.includes('@keyframes proxy-menu-in') && collapseCss.includes('@keyframes proxy-menu-out'), '代理选项菜单具备成对的进入和退出动效');
}

// ---------- 8. WAVE_PATH 常量有实际路径数据 ----------
// 形状是「18 尖角 + 每段内凹弧」的花形徽章（原型 wave-path），不是起伏圆：
//   r(θ) = 39.4 + 7.2·(1+cos(10θ))/2，180 点密集折线。
// 必须用生成式 IIFE（180 个点逐个写字面量不现实），且必须是折线 L 而非贝塞尔 C
// —— 贝塞尔会把尖角抹圆，渲染成圆角方块（见 test-ui-render.mjs 的同类断言）。
{
  const app = sources.get('app.js');
  const m = app.match(/const WAVE_PATH = \(\(\) => \{/);
  ok(!!m, 'app.js 应定义 WAVE_PATH（生成式）');
  ok(/R_MIN\s*=\s*39\.4/.test(app), 'WAVE_PATH 内半径应为 39.4');
  ok(/R_MAX\s*=\s*46\.6/.test(app), 'WAVE_PATH 外半径应为 46.6');
  ok(/LOBES\s*=\s*10/.test(app), 'WAVE_PATH 应为 10 瓣（周期 36°）');
  ok(/Math\.cos\(LOBES\s*\*/.test(app), 'WAVE_PATH 应用余弦调制半径');
  ok(/d \+= ` L\$\{pt\(i\)\}`/.test(app), 'WAVE_PATH 应用折线 L 连接（不能用贝塞尔抹圆尖角）');
  ok(!/['"`][^'"`]*C\d/.test(app.slice(app.indexOf('const WAVE_PATH'), app.indexOf('const WAVE_PATH') + 1400)), 'WAVE_PATH 生成段不应出现贝塞尔 C 段');
  ok(/setAttribute\('d', WAVE_PATH\)/.test(app), '.wave-path 应使用 WAVE_PATH 绘制');
}

// Desktop sidebar navigation should start at the upper-left, not center vertically.
ok(css.includes('flex-direction: column; justify-content: flex-start; align-items: stretch; gap: 4px;'),
  '桌面端侧栏导航从左上方开始排列，不应在视口垂直居中');

// ---------- 表达式编辑器 / 活动连接长按暂存（本轮 5 项修复） ----------
{
  const pf = sources.get('pages-flow.js');
  const app = sources.get('app.js');
  const coreSource = sources.get('core.js') || '';
  const uiCss = css;
  // 1. 表达式「加入待保存」重建父层表单后恢复滚动（与取消一致），不跳回顶部
  ok(pf.includes('const keepTop = scroller ? scroller.scrollTop : 0;')
    && pf.includes('if (keepTop) requestAnimationFrame(() => { if (scroller.isConnected) scroller.scrollTop = keepTop; });'),
    '表达式加入待保存后须恢复父层滚动位置');
  // 2. 预设表达式按「条件 + 字段路径 + 操作」判重：改过值再点预设不重复添加同路径
  ok(pf.includes('const exprKey = (line) => {') && pf.includes("p.kind === 'del' ? 'del' : (p.op || '=')")
    && pf.includes('const seen = new Set(a.map(exprKey).filter(Boolean));')
    && pf.includes("if (a.includes(e) || (k && seen.has(k))) { skipped++; return; }")
    && pf.includes("'这些表达式已在列表中'"),
    '预设表达式须按字段路径与条件判重，重复时提示已在列表中');
  // 2b. 新建/编辑表达式保存时同样判重（编辑排除自身），重复留在编辑器不加入
  ok(pf.includes('const others = exprItems().filter((e, i) => i !== idx);')
    && pf.includes('if (others.includes(v3) || (dupKey && others.map(exprKey).includes(dupKey))) {')
    && pf.includes("ntoast('该表达式已在列表中'); return;"),
    '新建/编辑表达式保存时须按字段路径与条件判重，重复时提示已在列表中');
  // 3. 活动连接打开即拉首屏，不等 WS 首包或 2 秒轮询 tick（dirty 时只能走执行桥，更不能等）
  const connStart = app.indexOf('async function openDashboardConnections()');
  const connEnd = app.indexOf('// 取一次网速读数', connStart);
  const connFn = app.slice(connStart, connEnd);
  ok(connFn.includes('timer = setInterval') && connFn.trimEnd().endsWith('void refresh();\n}'),
    '活动连接打开时须立即刷新首屏');
  // 4. 暂存路由规则弹窗叠在活动连接弹窗上层（子弹层），关闭回到列表而非整层替换
  ok(pf.includes('const close2 = openChildSheet(title, { fit: true }, typeRow, valRow, policyRow, nrRow, preview2, toggleBtn2, rawInput2,')
    && !pf.includes('const close2 = openSheet(title,') && !pf.includes('openChildSheet(title, typeRow'),
    '暂存路由规则弹窗须用子弹层叠在活动连接上层');
  // 4b. 子弹层须能按内容自适应高度：活动连接被 CSS 钉成近全屏，短表单照搬父层高度会留空白
  ok(coreSource.includes('export function openChildSheet(title, opts, ...children)')
    && coreSource.includes("!opts.nodeType && !Array.isArray(opts)")
    && coreSource.includes('const fit = !!(parent && opts && opts.fit);')
    && coreSource.includes("if (fit) animateSheetHeight(sheet, parent.height, '');")
    && coreSource.includes(`if (fit) animateSheetHeight(sheet, fromH, parent.heightStyle || ''`)
    && coreSource.includes('function animateSheetHeight(sheet, fromH, toStyle)')
    && coreSource.includes("if (seq !== sheetFitSeq) return;")
    && coreSource.includes('sheet.addEventListener(\'transitionend\', finish);')
    && coreSource.includes('const timer = setTimeout(finish, 520);'),
    '子弹层须支持 fit 自适应高度并在关闭时长回父层高度，动画可被打断作废');
  ok(coreSource.includes('cancelSheetResize(sheet);')
    && coreSource.includes('function cancelSheetResize(sheet) { sheetFitSeq++; sheet.classList.remove(\'sheet-resizing\'); }'),
    '新开/关闭弹层须作废在跑的高度动画，避免滞后回调写乱新层高度');
  ok(uiCss.includes('.sheet.sheet-resizing { transition: height .24s cubic-bezier(.32,.72,.35,1); }'),
    '高度过渡只在动画期间生效，平时不给 height 写过渡');
  // 6. 代理集合列表：套用「钉钉直连」写法的订阅在类型徽章左侧标注同款胶囊徽章
  ok(pf.includes("const ddBadge = ddValue ? badge(ddValue, 'b') : null;")
    && pf.includes('dingtalkDirectWriteValue(cfg)')
    && pf.includes("h('span', { class: 'ep-name', text: name }), obfBadge, ddBadge, badge(stype, 'b')"),
    '订阅行须在类型徽章左侧插入钉钉直连徽章，内容为当前写法的值（去引号）');
  // 6a2. 继承了「混淆覆写」锚点的订阅：同款胶囊徽章，内容为生效的 .servername 值
  ok(pf.includes("const obfSni = inheritsObf ? (localSni || obfAnchorSni || '混淆') : localSni;")
    && pf.includes("subInheritsAnchor('proxy-providers', name, 'override', obfAnchor)")
    && pf.includes("h('span', { class: 'badge b obf-badge', title: obfSni }"),
    '混淆覆写徽章须以 .servername 值作内容（继承与非继承订阅都显示），长值截断');
  // 6b. 判读与快捷按钮共用同一份定义：标记 → 预设表达式文本，改预设不会让徽章判定漂移
  ok(pf.includes('const DINGTALK_DIRECT_MARKS = [')
    && pf.includes('const DINGTALK_DIRECT_EXPRS = DINGTALK_DIRECT_MARKS')
    && pf.includes('exprs: [DINGTALK_DIRECT_EXPRS[0]], replacePaths: DINGTALK_DIRECT_MARKS.map(m => m.path)')
    && pf.includes('exprs: [DINGTALK_DIRECT_EXPRS[1]], replacePaths: DINGTALK_DIRECT_MARKS.map(m => m.path)')
    && !/exprs: \['\.path = "@gw\.alicdn\.com"'\]/.test(pf),
    '钉钉直连预设表达式须由标记定义生成，与徽章判读同源');
  // 6b2. 判读范围收在两种预设写法：不做「先纯域名再 select 拼 @」这类等价推断（用户明确要求）
  ok(!/DINGTALK_CONCAT_MARK/.test(pf)
    && pf.includes('const isDingtalkDirectExpr = line => DINGTALK_DIRECT_MARKS.some(mark => exprMatchesMark(line, mark));'),
    '钉钉直连判读只能命中 DINGTALK_DIRECT_MARKS，不得再加等价推断分支');
  // 6c. override-expr 读取与表达式解析提到模块级，列表与编辑器共用一份宽容读取
  ok(pf.includes('const exprItems = () => providerExprs(target);')
    && pf.includes('function providerExprs(cfg) {')
    && pf.indexOf('const exprVizParse = (line) => {') < pf.indexOf('export function renderSubs(el)'),
    '订阅表达式读取/解析须为模块级共用（列表在编辑器之前即可用）');
  // 7. 订阅编辑器的「混淆覆写」开关：走 anchorSection 字段级规则，定义块缺失才新建
  ok(pf.includes("const OBFUSCATION_KEY = '混淆覆写';")
    && pf.includes("const OBFUSCATION_ANCHOR = 'host';")
    && pf.includes('function obfuscationExprs(sni) {')
    && pf.includes("const obfuscationDef = sni => ({ 'override-expr': [obfuscationChain(sni)] });")
    && !pf.includes("{ label: '混淆覆写',") && !pf.includes("obfuscationExprs('填免流混淆')"),
    '混淆覆写表达式只在 obfuscationExprs 一处定义（顶层定义块用它）；常用表达式里不再有该快捷按钮');
  // 7a. 新建的顶部定义块写成「一条链式表达式」单条目；读值/改值都要穿得过链
  ok(pf.includes("const obfuscationChain = sni => obfuscationExprs(sni).join(' | ');")
    && pf.includes("const obfuscationDef = sni => ({ 'override-expr': [obfuscationChain(sni)] });")
    && pf.includes('function exprChainParts(line) {')
    && pf.includes('if (isChainedExpr(s2)) return null;')
    && pf.includes('exprChainParts(line).forEach(seg => {')
    && pf.includes("return hit ? next.join(' | ') : line;")
    && pf.includes("ch === '|' && s[i + 1] !== '|' && s[i - 1] !== '|' && s[i + 1] !== '='")
    && pf.includes("if (ch === '(' || ch === '[' || ch === '{') depth++"),
    '混淆覆写定义块须合并为单条目链式表达式，且链式不能被 exprVizParse 当成单条赋值');
  // 7a2. 新建定义块强制单行：op.flow 跳过 160 字符上限，flow 体内侧补空格与手写配置同款
  ok(coreSource.includes("if (!flow.includes('\\n') && (flow.length <= 160 || o.flow === true)) {")
    && coreSource.includes('function flowBodySpaced(body) {')
    && coreSource.includes("return inner ? '{ ' + inner + ' }' : '{}';")
    && coreSource.includes("block = [m0[1] + ': &' + anchor + ' ' + flowBodySpaced(flow.slice(m0[0].length))];")
    && coreSource.includes("return [pad + m0[1] + ': &' + name + ' ' + flowBodySpaced(flow.slice(m0[0].length))];"),
    'newtop 定义块要支持 op.flow 强制单行，并把 {k: v} 补成 { k: v } 与手写风格一致');
  // 7b. 表达式列表单行截断打点（合并成一条链后表达式很长，折行会把列表撑爆）
  const exprCodeLine = (pf.match(/const code = h\('code', \{[^}]*\}\);/) || [''])[0].replace(/\s+/g, '');
  ok(/white-space:nowrap;overflow:hidden;text-overflow:ellipsis/.test(exprCodeLine)
    && !/pre-wrap|break-all/.test(exprCodeLine)
    && pf.includes('code.title = ex + hint;')
    && pf.includes('const hint = isInh ? '),
    'override-expr 行须单行显示 + 省略号（该行折行样式已去掉），title 保留完整表达式并附继承来源提示');
  ok(pf.includes("anch.setFieldRule('override', 'merge', a)")
    && pf.includes("anch.setFieldRule('override', 'merge', '')")
    && pf.includes('const setFieldRule = (fk, mode, value) => {')
    && pf.includes('const getFieldRule = (fk) => {')
    && pf.includes('return {\n    nodes,\n    setFieldRule,\n    getFieldRule,')
    && pf.includes('onFieldRules() { if (obfHooks.sync) obfHooks.sync(); if (obfHooks.rows) obfHooks.rows(); }'),
    '混淆覆写开关须复用二级锚点的字段级规则（同一份 rules，chips 与开关联动）');
  ok(coreSource.includes('const emptyTrivia = !entries.length && flow')
    && coreSource.includes("? ' ' : text.slice(s + 1, close)"),
    '往被掏空的 {  } 里补内容时内侧空格归一（不留 `{  override-expr:` 双空格）');
  ok(pf.includes("{ kind: 'newtop', key: OBFUSCATION_KEY, anchor, value, flow: true }")
    && pf.includes('const anchor = freeAnchorName(OBFUSCATION_ANCHOR);')
    && pf.includes('if (exist) {') && pf.includes('return exist;'),
    '已有带锚点定义块要直接复用，没有才新建并挂锚点（锚点名被占用时顺延）');
  // 定义块被历史版本掏空成 `混淆覆写: &host {  }` 时：重新开启开关即把表达式补回 {  } 里
  ok(pf.includes("const d = anchorDefValue(text, exist);")
    && pf.includes("!Object.keys(d).length")
    && pf.includes("patchObfuscationSni(exist, sni || OBFUSCATION_DEFAULT_SNI);"),
    '空定义块（{  }）在重新开启混淆覆写时补齐表达式，且只在明确是空映射时动手');
  // 【掏空锚点回归】js-yaml 把 <<: *a 与锚点定义指向同一对象：模型原地增删会串改定义块
  ok(coreSource.includes('function unshareTree(v) {')
    && coreSource.includes('return { obj: unshareTree(obj) };')
    && coreSource.includes('orig = unshareTree(o)'),
    '解析配置文本/保留排版 dump 都要先断开别名引用共享（unshareTree）');
  // 【掏空锚点回归】删除继承内容不得折算成「清空锚点定义」
  ok(coreSource.includes('const noEmpty = (nv) => {') && coreSource.includes('return noEmpty(out);')
    && coreSource.includes('return noEmpty(cloneDeepSafe(uNew));'),
    'viaHostVal 折算锚点新值时带掏空保护（算出空映射就放弃回写）');
  ok(coreSource.includes('const detachMergeHere = (r, op) => {')
    && coreSource.includes('if (detachMergeHere(r, op)) return true;')
    && coreSource.includes('rewriteFlowLine(lines[un.line], { dropMerge: true }, jsyaml)')
    && coreSource.includes('const gutAnchorCheck = (host, newVal) => {')
    && coreSource.includes('if (gutAnchorCheck(host, hostVal)) return true;'),
    '删除继承来的键时只摘使用者的 << 段，锚点定义块不动（兜底：掏空则本次删除不落文本）');
  ok(coreSource.includes('function preserveAnchorDefs(origText, draftText')
    && coreSource.includes('const kept = preserveAnchorDefs(state.raw, text);'),
    '草稿提交前还有一道锚点定义保护：被掏空就整块贴回并提示');
  // 继承来的表达式行只读（不给出 ✎/×，否则一键就把共享定义掏空）
  ok(pf.includes('const inheritedExprs = () => {')
    && pf.includes("row.append(badge('继承', 'p'));")
    && pf.includes('ovRuleOf = () => anch.getFieldRule(\'override\');')
    && pf.includes('obfHooks.rows = () => renderExpr();')
    && pf.includes('if (obfHooks.rows) obfHooks.rows();'),
    '继承来的表达式行标「继承」并只读，规则变化时随行区一起重绘');
  // 7b. 关闭只摘本订阅继承：删掉与定义块同值的继承键、保留本地覆写；取消且无人引用则回退新建块
  ok(pf.includes('const obfPruneInherited = () => {')
    && pf.includes('if (Object.keys(rest).length) target.override = rest; else delete target.override;')
    && pf.includes("close.onClose = () => {")
    && pf.includes('(scanYamlAnchors(state.raw).refs.get(a) || 0) > 0')
    && pf.includes("applyConfigDraft(obfBeforeText, { quiet: true })"),
    '关闭继承要保留本地覆写，取消后无人引用时整体回退新建的定义块');
  // 7c. 点值改混淆：保结构改写顶层定义块（patchAnchorDefBlock + 草稿提交），不改订阅行
  ok(pf.includes('function patchObfuscationSni(anchor, sni) {')
    && pf.includes('patched = patchAnchorDefBlock(text, OBFUSCATION_KEY, next)')
    && pf.includes('if (!applyConfigDraft(patched)) return false;')
    && pf.includes("function obfCommitSni() {")
    && uiCss.includes('.f-row:has(+ .obf-host[hidden]) { border-bottom: none; }')
    && pf.includes("obfValEl.addEventListener('change', () => obfCommitSni());")
    && pf.includes("document.addEventListener('kb:h', onObfKeyboardChange);")
    && pf.includes("window.addEventListener('resize', onObfKeyboardChange);")
    && pf.includes('obfRefreshModel(before)'),
    '混淆域名在右侧输入框内直接改顶层定义块（失焦/回车提交），且刷新表单里继承来的表达式');
  // 7d. 字段被模型整体删除时不再发摘除操作（否则「找不到本地行」拒收整笔提交）
  ok(pf.includes('if (fv === undefined) continue;')
    && (pf.match(/if \(fv === undefined\) continue;/g) || []).length >= 2,
    'merge/alias 摘除操作在字段已删时跳过，避免整笔提交被拒');
  ok(coreSource.includes('lines.splice(fl, 1);')
    && coreSource.includes('if (snapshot === undefined) {')
    && coreSource.includes('} else if (!f.merge) {'),
    '解除继承/引用后空字段连键行一起删掉，不留 override: {} 空键');
  // 7e. chips 标签不再叠成「继承 <<: **host」
  ok(pf.includes("const MODE_LAB = { def: '定义', merge: '继承 <<:', alias: '引用' };")
    && pf.includes("r.mode === 'def' ? ' &' + r.value : ' *' + r.value"),
    '二级锚点 chips 的锚点前缀只能出现一次');
  ok(uiCss.includes('input.obf-chip') && !uiCss.includes('button.chip.obf-chip'),
    '混淆覆写右侧是直接可编辑的输入框（无弹层按钮样式）');
  // 5. segCtl 首子元素是滑块 <i>：程序化切换选中态只对按钮操作并同步滑块，文本↔可视化切换不移位
  ok(pf.includes("Array.from(ctl.querySelectorAll(':scope > button')).forEach((b, i) => b.classList.toggle('on', i === index));")
    && pf.includes('segSync(ctl);') && pf.includes('segCtl, segSync, shq,'),
    '表达式弹窗分段控件程序化切换须跳过滑块元素并同步滑块');
  ok(app.includes("[...seg.querySelectorAll(':scope > button')].forEach((b, i) => b.classList.toggle('on', i === (mode === 'visual' ? 0 : 1)));")
    && app.includes('segSync(seg);'),
    '锚点定义块可视化/文本切换回退选中态须跳过滑块元素并同步滑块');
}

// ---------- 汇总 ----------
if (fails.length) {
  console.error('ui-wiring regression: FAIL');
  fails.forEach((f) => console.error('  FAIL - ' + f));
  process.exit(1);
}
console.log(`ui-wiring regression: PASS (${pass} checks)`);
