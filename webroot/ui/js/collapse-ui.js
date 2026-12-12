// Shared fold controls and the NA800-style grid-row reveal used across the UI.
let collapseSerial = 0;
const COLLAPSE_MS = 500;

function prepareCollapseBody(body) {
  if (!body._collapseInner) {
    const doc = body.ownerDocument;
    const inner = doc.createElement('div');
    inner.className = 'collapse-body-inner';
    inner.append(...Array.from(body.childNodes));
    body.append(inner);
    body._collapseInner = inner;
  }
  body.classList.add('collapse-grid-body');
  if (body._collapseOpen == null) {
    body._collapseOpen = !body.hidden;
    if (body._collapseOpen) body.classList.add('collapse-grid-open');
  }
}

// Match NA800's .xb/.pg-body: transition grid-template-rows from 0fr to 1fr.
// Unlike a measured pixel height, the grid row follows content added during lazy loading
// or async refresh, so the body never clips at an obsolete first-frame height.
export function animateCollapseBody(body, open, beforeOpen) {
  if (!body) return;
  prepareCollapseBody(body);
  clearTimeout(body._collapseTimer);
  if (body._collapseRaf) cancelAnimationFrame(body._collapseRaf);
  body._collapseRaf = 0;
  const isOpen = !!open;
  const reduce = body.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (reduce) {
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
      if (body.hidden || !body._collapseOpen) return;
      body.classList.add('collapse-grid-open');
    });
  } else {
    if (!body._collapseOpen && body.hidden) return;
    body._collapseOpen = false;
    body.classList.remove('collapse-grid-open');
    body._collapseTimer = setTimeout(() => {
      body._collapseTimer = 0;
      if (!body._collapseOpen) body.hidden = true;
    }, COLLAPSE_MS + 70);
  }
}

// Called by force-dismiss paths (page navigation / modal teardown) that must not animate.
export function resetCollapseBody(body, open = false) {
  if (!body) return;
  prepareCollapseBody(body);
  clearTimeout(body._collapseTimer);
  if (body._collapseRaf) cancelAnimationFrame(body._collapseRaf);
  body._collapseTimer = 0; body._collapseRaf = 0;
  body._collapseOpen = !!open;
  body.hidden = !open;
  body.classList.toggle('collapse-grid-open', !!open);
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
export function bindCollapsibleCard(card, head, body, button, onToggle) {
  card.classList.add('collapsible-card');
  head.classList.add('collapse-card-head');
  head.tabIndex = 0;
  head.setAttribute('role', 'group');
  head.setAttribute('aria-label', (head.querySelector('h3, .proxy-group-name')?.textContent || '卡片') + '，按 Enter 或空格展开或收起');
  head.setAttribute('aria-expanded', button.getAttribute('aria-expanded'));
  if (!body.id) body.id = 'collapse-panel-' + (++collapseSerial);
  button.setAttribute('aria-controls', body.id);
  button._collapseHead = head;
  card.addEventListener('click', event => {
    const target = event.target;
    if (event.defaultPrevented || !target?.closest || target.closest('.collapsible-card') !== card) return;
    if (target.closest('button, a, input, select, textarea, label, [contenteditable], [role="button"], [role="switch"], [role="checkbox"], [data-collapse-ignore]')) return;
    if (body.contains(target) || (target !== card && !head.contains(target))) return;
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
