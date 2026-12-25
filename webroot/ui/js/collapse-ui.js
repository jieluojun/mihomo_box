// Shared collapse controls. The motion follows Zashboard's measured-height animation
// instead of a grid-row transition, so proxy and tools cards settle at their exact height.
let collapseSerial = 0;

function prepareCollapseBody(body) {
  if (!body._collapseInner) {
    const doc = body.ownerDocument;
    const inner = doc.createElement('div');
    inner.className = 'collapse-body-inner';
    inner.append(...Array.from(body.childNodes));
    body.append(inner);
    body._collapseInner = inner;
  }
  if (body._collapseOpen == null) body._collapseOpen = !body.hidden;
}

export function animateCollapseBody(body, open, beforeOpen) {
  if (!body) return;
  const isOpen = !!open;
  const view = body.ownerDocument?.defaultView;
  const reduced = view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const fromHeight = body.hidden ? 0 : body.getBoundingClientRect().height;
  // 添加背景图后透明度恒为 1（见 glassBackdrop）：1→1 不会让节点失去背景采样
  // 卡体内没有 backdrop-filter 元素的（data-fade-under-glass）例外，仍保留淡出，与无背景时一致。
  const lockOpacity = glassBackdrop(body) && !body.hasAttribute('data-fade-under-glass');
  const fromOpacity = lockOpacity ? 1 : (body.hidden ? 0 : Number(view?.getComputedStyle(body).opacity || 1));
  const id = (body._collapseMotionId || 0) + 1;
  body._collapseMotionId = id;
  body._collapseAnimations?.forEach(animation => animation.cancel());
  body._collapseAnimations = [];
  body._collapseOpen = isOpen;
  if (isOpen) {
    body.hidden = false;
    if (beforeOpen) beforeOpen();
  }
  prepareCollapseBody(body);
  const finish = () => {
    if (body._collapseMotionId !== id) return;
    body.hidden = !isOpen;
    body.style.height = '';
    body.style.opacity = '';
    body.classList.remove('collapse-motion-height');
    body._collapseAnimations = [];
  };
  if (reduced || typeof body.animate !== 'function') {
    finish();
    return;
  }
  body.hidden = false;
  body.classList.add('collapse-motion-height');
  body.style.height = `${fromHeight}px`;
  body.style.opacity = lockOpacity ? '' : String(fromOpacity);
  void body.offsetHeight;
  const targetHeight = isOpen ? body.scrollHeight : 0;
  const targetOpacity = isOpen || lockOpacity ? 1 : 0;
  const duration = 260;
  const easing = 'cubic-bezier(0.34, 0.1, 0.2, 1)';
  const animation = body.animate([
    { height: `${fromHeight}px`, opacity: fromOpacity },
    { height: `${targetHeight}px`, opacity: targetOpacity },
  ], { duration, easing, fill: 'both' });
  body._collapseAnimations = [animation];
  animation.finished.then(finish, () => {});
}

// Proxy-group grids mount node cards progressively on animation frames. A measured-height
// tween would target only the first batch and then jump as later batches arrive; keep this
// content-driven 0fr/1fr path for that one dynamic list while tools use Zashboard height motion.
export function animateDynamicCollapseBody(body, open, beforeOpen) {
  if (!body) return;
  prepareCollapseBody(body);
  clearTimeout(body._collapseTimer);
  if (body._collapseRaf) cancelAnimationFrame(body._collapseRaf);
  body._collapseRaf = 0;
  body.classList.add('collapse-grid-body');
  const isOpen = !!open;
  const reduced = body.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    body._collapseOpen = isOpen;
    body.hidden = !isOpen;
    body.classList.toggle('collapse-grid-open', isOpen);
    if (isOpen && beforeOpen) beforeOpen();
    return;
  }
  if (isOpen) {
    body.hidden = false;
    if (beforeOpen) beforeOpen();
    if (body._collapseOpen) return;
    body._collapseOpen = true;
    body._collapseRaf = requestAnimationFrame(() => {
      body._collapseRaf = 0;
      if (!body.hidden && body._collapseOpen) body.classList.add('collapse-grid-open');
    });
  } else {
    if (!body._collapseOpen && body.hidden) return;
    body._collapseOpen = false;
    body.classList.remove('collapse-grid-open');
    body._collapseTimer = setTimeout(() => {
      body._collapseTimer = 0;
      if (!body._collapseOpen) body.hidden = true;
    }, 570);
  }
}

export function resetCollapseBody(body, open = false) {
  if (!body) return;
  prepareCollapseBody(body);
  body._collapseMotionId = (body._collapseMotionId || 0) + 1;
  body._collapseAnimations?.forEach(animation => animation.cancel());
  body._collapseAnimations = [];
  clearTimeout(body._collapseTimer);
  if (body._collapseRaf) cancelAnimationFrame(body._collapseRaf);
  body._collapseTimer = 0; body._collapseRaf = 0;
  body._collapseOpen = !!open;
  body.hidden = !open;
  body.style.height = '';
  body.style.opacity = '';
  body.classList.remove('collapse-motion-height');
  if (body.classList.contains('collapse-grid-body')) body.classList.toggle('collapse-grid-open', !!open);
}

// Zashboard CollapseCard-style preview/content swap: animate the shared body height
// and cross-fade the preview and full content instead of collapsing a grid row.
// 添加自定义背景图后，节点卡片带 backdrop-filter。浏览器把带 opacity 动画（透明度不为 1）的祖先当作
// 背景根：其中的模糊只采样它自己的内容，动画期间节点会先显示为透明，结束后才变成模糊。
// 所以此时只做高度动画，内容的透明度直接保持为 1。
function glassBackdrop(el) {
  return !!el?.ownerDocument?.documentElement?.hasAttribute('data-custom-bg');
}

export async function animateCollapseContentSwap(body, preview, content, open) {
  if (!body || !preview || !content) return;
  const id = (body._collapseMotionId || 0) + 1;
  body._collapseMotionId = id;
  body._collapseOpen = !!open;
  const view = body.ownerDocument.defaultView;
  const fromHeight = body.getBoundingClientRect().height;
  const fromPreview = view.getComputedStyle(preview).opacity;
  const fromContent = view.getComputedStyle(content).opacity;
  const glass = glassBackdrop(body);
  body._collapseAnimations?.forEach(animation => animation.cancel());
  body._collapseAnimations = [];
  body.style.height = `${fromHeight}px`;
  preview.hidden = false;
  content.hidden = false;
  preview.style.opacity = fromPreview;
  content.style.opacity = glass ? '1' : fromContent;
  body.classList.add('collapse-motion-body-transitioning');
  void body.offsetHeight;
  const reduced = view.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const raf = view.requestAnimationFrame?.bind(view);
  // Like Zashboard's useCollapseMotion, let both slots settle across two frames before
  // measuring. Provider proxy grids can need a frame to lay out content-visibility nodes.
  if (!reduced && raf) await new Promise(resolve => raf(() => raf(resolve)));
  if (body._collapseMotionId !== id) return;
  const target = open ? content : preview;
  const targetHeight = target.offsetHeight;
  const duration = reduced ? 0 : 260;
  const easing = 'cubic-bezier(0.34, 0.1, 0.2, 1)';
  if (duration) {
    const animations = [
      body.animate({ height: [`${fromHeight}px`, `${targetHeight}px`] }, { duration, easing, fill: 'both' }),
      preview.animate({ opacity: [fromPreview, open ? '0' : '1'] }, { duration, easing, fill: 'both' }),
      ...(glass ? [] : [content.animate({ opacity: [fromContent, open ? '1' : '0'] }, { duration, easing, fill: 'both' })]),
    ];
    body._collapseAnimations = animations;
    await Promise.allSettled(animations.map(animation => animation.finished));
    if (body._collapseMotionId !== id) return;
    animations.forEach(animation => animation.cancel());
  }
  if (body._collapseMotionId !== id) return;
  body._collapseAnimations = [];
  body.style.height = '';
  preview.style.opacity = '';
  content.style.opacity = '';
  body.classList.remove('collapse-motion-body-transitioning');
  body.classList.toggle('collapse-motion-open', !!open);
  preview.hidden = !!open;
  content.hidden = !open;
}

export function syncCollapseButton(button, open, label = '') {
  const action = open ? '收起' : '展开';
  button.type = 'button';
  button.classList.add('btn', 'sm', 'circle', 'collapse-toggle');
  button.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${open ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'}"/></svg>`;
  button.setAttribute('aria-expanded', String(!!open));
  button.setAttribute('aria-label', action + (label ? ' ' + label : ''));
  button.title = button.getAttribute('aria-label');
  if (button._collapseHead) button._collapseHead.setAttribute('aria-expanded', String(!!open));
}
export function createCollapseButton(open, onToggle, label = '') {
  const button = document.createElement('button');
  syncCollapseButton(button, open, label);
  button.onclick = event => { event.stopPropagation(); onToggle(); };
  return button;
}
export function bindCollapsibleCard(card, head, body, button, onToggle, options = {}) {
  card.classList.add('collapsible-card');
  head.classList.add('collapse-card-head');
  head.tabIndex = 0;
  head.setAttribute('role', 'group');
  head.setAttribute('aria-label', (head.querySelector('h3, .proxy-group-name')?.textContent || '卡片') + '，按 Enter 或空格展开或收起');
  head.setAttribute('aria-expanded', button?.getAttribute('aria-expanded') || String(!body.hidden));
  if (!body.id) body.id = 'collapse-panel-' + (++collapseSerial);
  if (button) {
    button.setAttribute('aria-controls', body.id);
    button._collapseHead = head;
  }
  card.addEventListener('click', event => {
    const target = event.target;
    if (event.defaultPrevented || !target?.closest || target.closest('.collapsible-card') !== card) return;
    if (target.closest('button, a, input, select, textarea, label, [contenteditable], [role="button"], [role="switch"], [role="checkbox"], [data-collapse-ignore]')) return;
    if (options.ignoreSelector && target.closest(options.ignoreSelector)) return;
    if (!options.clickAnywhere && (body.contains(target) || (target !== card && !head.contains(target)))) return;
    const selection = card.ownerDocument.defaultView?.getSelection();
    if (selection && !selection.isCollapsed && card.contains(selection.anchorNode)) return;
    onToggle();
  });
  head.addEventListener('keydown', event => {
    if (event.target !== head || event.repeat || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    onToggle();
  });
}
