/* PROTOTYPE, throwaway. Ticket #19 — menu-only canvas locate.
   Single file wiring; no framework, no persistence. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const state = {
  query: '',
  touch: false,
  matrix: false,
  menu: null,          // { sessionId, x, y }
  dialog: null,        // { sessionId }
  canvasView: CURRENT_CANVAS.id,
  highlight: null,     // { canvasId, sessionId }
  dragging: false,
};

/* ---------------- state helpers ---------------- */

function rowState(s) {
  if (s.blank) return 'blank';
  if (s.home) {
    const here = s.home === CURRENT_CANVAS.id;
    if (s.archived) return here ? 'archived-here' : 'archived-else';
    return here ? 'here' : 'else';
  }
  return s.archived ? 'archived' : 'unimported';
}

const isHere = (st) => ['here', 'archived-here'].includes(st);
const isElse = (st) => ['else', 'archived-else'].includes(st);
const canDrag = (s) => !s.blank && !s.archived;

function canvasName(id) {
  return id === OTHER_CANVAS.id ? OTHER_CANVAS.name : CURRENT_CANVAS.name;
}

/* ---------------- render ---------------- */

function render() {
  document.body.classList.toggle('touch-mode', state.touch);
  renderSidebar();
  renderCanvas();
  renderProtobar();
  renderMenu();
  renderDialog();
  renderMatrix();
}

function renderProtobar() {
  $('#touchChip').classList.toggle('on', state.touch);
  $('#matrixChip').classList.toggle('on', state.matrix);
  $('#protoHint').textContent = state.touch
    ? '触屏：点「…」打开会话菜单；定位只在菜单里'
    : '悬停 / 右键 / 「…」打开会话菜单；定位只在菜单里';
}

/* ---------------- sidebar ---------------- */

function renderSidebar() {
  const q = state.query.trim();
  const parts = [];
  parts.push(`
    <div class="sidebar-brand">
      <span class="brand-mark">TD</span>
      <span class="brand-name">工作区</span>
    </div>
    <button class="sidebar-new" data-action="new-session">
      ${icon('plus')}<span>新建会话</span><kbd class="shortcut">⌘N</kbd>
    </button>
    <div class="sidebar-search">
      ${icon('search')}<input data-input="search" placeholder="搜索会话"
        value="${esc(state.query)}" autocomplete="off" aria-label="搜索会话" />
    </div>`);

  if (q) {
    const results = Object.values(SESSIONS).filter(s =>
      s.title.toLowerCase().includes(q.toLowerCase())
    );
    parts.push(`<div class="side-section"><span class="side-section-label">搜索结果</span></div>`);
    parts.push(`<div class="side-scroll search-scroll">`);
    parts.push(results.length
      ? results.map(searchRowHtml).join('')
      : `<div class="empty-hint">没有匹配的会话</div>`);
    parts.push(`<div class="search-note">${icon('warn')}
      <span>搜索结果行没有会话菜单，也没有拖拽和行内动作。
      导入与定位入口只在工作区树的行上。</span></div>`);
    parts.push(`</div>`);
  } else {
    parts.push(`<div class="side-section"><span class="side-section-label">工作区</span></div>`);
    parts.push(`<div class="side-scroll">`);
    for (const ws of WORKSPACES) {
      const ids = WS_SESSIONS[ws.id] || [];
      if (!ids.length) continue;
      parts.push(`
        <div class="ws-group">
          <div class="ws-head">
            ${icon('chevron', 'chev')}${icon('folder', 'folder')}
            <span class="ws-name">${esc(ws.name)}</span>
            <span class="ws-path">${esc(ws.path)}</span>
          </div>
          ${ids.map(id => sessionRowHtml(SESSIONS[id])).join('')}
        </div>`);
    }
    parts.push(`</div>`);
  }

  parts.push(`
    <div class="sidebar-foot">
      <span class="avatar"></span><span>本地工作区</span>
      <span class="spacer"></span>
      <span class="proto-note">原型数据</span>
    </div>`);

  $('#sidebar').innerHTML = parts.join('');
}

function searchRowHtml(s) {
  return `<div class="search-row" data-session="${s.id}">
    <span class="search-title">${esc(s.title)}</span>
    <span class="search-path">${esc(wsName(s.ws))}</span>
  </div>`;
}

function wsName(id) {
  return WORKSPACES.find(w => w.id === id)?.name || '';
}

function sessionRowHtml(s) {
  const st = rowState(s);
  const classes = ['session-row'];
  if (st === 'blank') classes.push('is-blank');
  if (s.archived) classes.push('is-archived');
  if (st !== 'blank') classes.push('has-actions');
  if (state.menu?.sessionId === s.id) classes.push('menu-open');

  let leading = `<span class="leading">${canDrag(s) ? icon('grip') : ''}</span>`;
  if (s.archived) leading = `<span class="leading">${icon('archive')}</span>`;

  const badges = [];
  if (s.running) badges.push('<span class="badge-dot running" title="运行中"></span>');
  if (s.locked) badges.push(`<span class="badge-icon" title="只读快照">${icon('lock')}</span>`);
  if (s.blank) badges.push('<span class="badge-text">尚无轮次</span>');

  const more = st === 'blank' ? '' : `
    <button class="icon-btn row-more" data-action="session-menu" data-session="${s.id}"
      title="更多" aria-label="更多">${icon('more')}</button>`;

  return `<div class="${classes.join(' ')}" data-session="${s.id}" tabindex="0"
      ${canDrag(s) ? 'draggable="true"' : ''}>
    ${leading}
    <span class="session-title">${esc(s.title)}</span>
    <span class="session-badges">${badges.join('')}</span>
    <span class="session-meta">${esc(s.updated)}</span>
    <span class="row-actions">${more}</span>
  </div>`;
}

/* ---------------- canvas ---------------- */

function renderCanvas() {
  const canvas = state.canvasView === OTHER_CANVAS.id ? OTHER_CANVAS : CURRENT_CANVAS;
  const frames = FRAMES[canvas.id] || [];

  const parts = [];
  parts.push(`<div class="canvas-id">${icon('canvas')}<span>${esc(canvas.name)}</span><span class="muted">画布</span></div>`);
  parts.push(`<span class="chip">${frames.length} 个分区</span>`);
  if (canvas.id !== CURRENT_CANVAS.id) {
    parts.push(`<button class="btn ghost small" data-action="back-current">${icon('chevron', 'back-icon')}返回当前画布</button>`);
  }
  parts.push('<span class="spacer"></span>');
  parts.push(`<span class="legend">${icon('locate')}定位入口在会话菜单里</span>`);
  $('#canvasTop').innerHTML = parts.join('');

  $('#frameLayer').innerHTML = frames.map(f => frameHtml(f, canvas.id)).join('');
  $('#canvasViewport').classList.toggle('drag-active', state.dragging);
}

function frameHtml(f, canvasId) {
  const s = SESSIONS[f.sessionId];
  if (!s) return '';
  let chip;
  if (f.kind === 'locked') chip = `<span class="chip warn">${icon('lock')}只读快照</span>`;
  else if (s.running) chip = `<span class="chip accent">运行中</span>`;
  else chip = `<span class="chip green">可写</span>`;

  const located = state.highlight?.canvasId === canvasId && state.highlight?.sessionId === s.id;
  const kindCls = f.kind === 'locked' ? 'state-locked' : '';

  const turns = (f.turns || []).map(([q, a], i) => `
    <div class="turn">
      <span class="turn-no">${i + 1}</span>
      <div><div class="turn-q">${esc(q)}</div><div class="turn-a">${esc(a)}</div></div>
    </div>`).join('');

  return `<div class="frame ${kindCls} ${located ? 'is-located' : ''}" data-frame="${s.id}"
      style="left:${f.x}px; top:${f.y}px">
    <div class="frame-head">
      <span class="dot"></span>
      <span class="frame-title">${esc(s.title)}</span>
      ${chip}
    </div>
    <div class="frame-sub">
      <span>${s.turns} 轮</span><span class="sep">·</span>
      <span>归属本画布</span><span class="sep">·</span>
      <span>g${s.generation || 1}</span>
    </div>
    <div class="turn-stack">${turns}</div>
  </div>`;
}

/* ---------------- menu ---------------- */

function menuItems(s) {
  const st = rowState(s);
  if (st === 'blank') return [];
  const items = [];
  if (isHere(st)) items.push({ id: 'locate', label: '在画布中定位', icon: 'locate' });
  else if (isElse(st)) items.push({ id: 'open-home', label: `打开归属画布「${OTHER_CANVAS.name}」`, icon: 'link' });
  else items.push({ id: 'import', label: '导入会话…', icon: 'import' });
  items.push({ id: 'open-sidebar', label: '在侧边栏打开', icon: 'sidebar' });
  items.push({ id: 'copy-id', label: '复制会话 ID' });
  items.push({ id: '__sep' });
  if (s.archived) items.push({ id: 'unarchive', label: '取消归档', icon: 'archive' });
  else items.push({ id: 'archive', label: '归档', icon: 'archive' });
  return items;
}

function renderMenu() {
  const root = $('#menuRoot');
  if (!state.menu) { root.innerHTML = ''; return; }
  const s = SESSIONS[state.menu.sessionId];
  const items = menuItems(s);
  const html = items.map(it => {
    if (it.id === '__sep') return '<div class="menu-sep"></div>';
    return `<button class="menu-item" data-action="menu-item" data-id="${it.id}" data-session="${s.id}"
      role="menuitem">
      ${it.icon ? icon(it.icon) : '<span class="menu-icon-gap"></span>'}
      <span>${esc(it.label)}</span>
    </button>`;
  }).join('');
  root.innerHTML = `<div class="menu" id="sessionMenu" style="left:${state.menu.x}px; top:${state.menu.y}px"
      role="menu" aria-label="会话菜单">${html}</div>`;
  requestAnimationFrame(clampMenu);
}

function clampMenu() {
  const menu = $('#sessionMenu');
  if (!menu) return;
  const r = menu.getBoundingClientRect();
  const pad = 8;
  if (r.left < pad) menu.style.left = `${pad}px`;
  if (r.right > innerWidth - pad) menu.style.left = `${Math.max(pad, innerWidth - r.width - pad)}px`;
  if (r.bottom > innerHeight - pad) menu.style.top = `${Math.max(pad, innerHeight - r.height - pad)}px`;
}

function openMenu(sessionId, x, y) {
  state.menu = { sessionId, x, y };
  render();
}

function closeMenu() {
  if (!state.menu) return;
  state.menu = null;
  render();
}

/* ---------------- dialog ---------------- */

function renderDialog() {
  const root = $('#dialogRoot');
  if (!state.dialog) { root.innerHTML = ''; return; }
  const s = SESSIONS[state.dialog.sessionId];
  root.innerHTML = `<div class="modal-backdrop" data-action="dialog-backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-label="导入会话">
      <div class="modal-head">
        <span class="modal-title">导入会话…</span>
        <button class="icon-btn" data-action="dialog-close" aria-label="关闭">${icon('close')}</button>
      </div>
      <div class="modal-body">
        <p>从侧边栏把「<strong>${esc(s.title)}</strong>」放进当前画布。</p>
        <p class="muted">本原型只演示入口；导入流程本身不在这个原型的范围内。</p>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-action="dialog-close">取消</button>
        <button class="btn primary" data-action="dialog-confirm">继续（原型）</button>
      </div>
    </div>
  </div>`;
}

/* ---------------- matrix ---------------- */

function renderMatrix() {
  const overlay = $('#matrixOverlay');
  if (!state.matrix) { overlay.hidden = true; overlay.innerHTML = ''; return; }
  overlay.hidden = false;
  const head = ['行状态', '拖拽', '会话菜单', '结果'];
  overlay.innerHTML = `<div class="matrix-panel">
    <div class="matrix-head">
      <div>
        <div class="matrix-title">状态矩阵 · 仅菜单定位</div>
        <div class="matrix-sub">行内不渲染任何画布标记或快捷按钮；菜单是桌面、键盘、触屏共用的唯一定位入口。</div>
      </div>
      <button class="icon-btn" data-action="toggle-matrix" aria-label="关闭状态矩阵">${icon('close')}</button>
    </div>
    <table class="matrix-table">
      <thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${MATRIX.map(r => `<tr>${r.map((c, i) => `<td class="${i === 0 ? 'state-cell' : ''}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>
    <div class="matrix-foot">原型 chrome，不是设计的一部分。菜单标签按会话是否已导入、归属哪个画布决定。</div>
  </div>`;
}

/* ---------------- actions ---------------- */

function locate(sessionId) {
  const s = SESSIONS[sessionId];
  const home = s.home || CURRENT_CANVAS.id;
  state.canvasView = home;
  state.highlight = { canvasId: home, sessionId };
  state.menu = null;
  render();
  requestAnimationFrame(() => {
    const frame = $(`.frame[data-frame="${sessionId}"]`);
    frame?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
  });
  showToast(home === CURRENT_CANVAS.id
    ? `已定位到画布中的「${s.title}」`
    : `已打开归属画布「${canvasName(home)}」并定位「${s.title}」`);
  setTimeout(() => { state.highlight = null; renderCanvas(); }, 1800);
}

function openSidebar(sessionId) {
  state.menu = null;
  render();
  showToast(`在侧边栏打开「${SESSIONS[sessionId].title}」（原型）`);
}

function importSession(sessionId) {
  state.menu = null;
  state.dialog = { sessionId };
  render();
}

function showToast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(showToast.t);
  showToast.t = setTimeout(() => { el.hidden = true; }, 2400);
}

function handleMenuAction(id, sessionId) {
  switch (id) {
    case 'locate':
    case 'open-home': return locate(sessionId);
    case 'import': return importSession(sessionId);
    case 'open-sidebar': return openSidebar(sessionId);
    case 'copy-id':
      state.menu = null; render();
      return showToast(`会话 ID：${sessionId}（原型未写入剪贴板）`);
    case 'archive':
      state.menu = null; render();
      return showToast(`归档「${SESSIONS[sessionId].title}」（原型）`);
    case 'unarchive':
      state.menu = null; render();
      return showToast(`取消归档「${SESSIONS[sessionId].title}」（原型）`);
    default: return closeMenu();
  }
}

/* ---------------- events ---------------- */

function findRow(el) {
  return el.closest?.('.session-row');
}

function openMenuFromButton(btn) {
  const row = findRow(btn);
  if (!row) return;
  const r = btn.getBoundingClientRect();
  openMenu(row.dataset.session, r.left - 150, r.bottom + 4);
}

function openMenuFromRow(row, x, y) {
  if (rowState(SESSIONS[row.dataset.session]) === 'blank') return;
  openMenu(row.dataset.session, x, y);
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) {
    if (!e.target.closest('#sessionMenu')) closeMenu();
    return;
  }
  const action = el.dataset.action;
  const sessionId = el.dataset.session;

  switch (action) {
    case 'toggle-touch': state.touch = !state.touch; return render();
    case 'toggle-matrix': state.matrix = !state.matrix; return render();
    case 'back-current': state.canvasView = CURRENT_CANVAS.id; return renderCanvas();
    case 'new-session': return showToast('新建会话与 provider 选择见对应设计。');

    case 'session-menu':
      e.stopPropagation();
      return openMenuFromButton(el);
    case 'menu-item':
      e.stopPropagation();
      return handleMenuAction(el.dataset.id, sessionId);

    case 'dialog-close':
    case 'dialog-backdrop':
      state.dialog = null; return render();
    case 'dialog-confirm':
      state.dialog = null; render();
      return showToast('打开导入流程（原型）');
    default:
      return;
  }
});

document.addEventListener('contextmenu', (e) => {
  const row = findRow(e.target);
  if (!row) return;
  e.preventDefault();
  if (rowState(SESSIONS[row.dataset.session]) === 'blank') return;
  openMenuFromRow(row, e.clientX, e.clientY);
});

document.addEventListener('keydown', (e) => {
  const typing = e.target.matches?.('input, textarea, [contenteditable]');
  if (e.key === 'Escape') {
    if (state.menu) { closeMenu(); return; }
    if (state.dialog) { state.dialog = null; return render(); }
  }
  if (typing) return;
  if (e.key.toLowerCase() === 'm') { state.matrix = !state.matrix; return render(); }

  const row = e.target.closest?.('.session-row');
  if (row && e.shiftKey && e.key === 'F10') {
    e.preventDefault();
    const r = row.getBoundingClientRect();
    return openMenuFromRow(row, Math.min(r.left + 40, innerWidth - 240), r.top + 8);
  }
});

document.addEventListener('input', (e) => {
  if (e.target.dataset.input === 'search') {
    state.query = e.target.value;
    renderSidebar();
    const input = $('[data-input="search"]');
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  }
});

/* drag availability: only non-blank, non-archived workspace-tree rows */
document.addEventListener('dragstart', (e) => {
  const row = findRow(e.target);
  if (!row || !canDrag(SESSIONS[row.dataset.session])) { e.preventDefault(); return; }
  state.dragging = true;
  e.dataTransfer.effectAllowed = 'copy';
  e.dataTransfer.setData('application/x-dsh-session', row.dataset.session);
  renderCanvas();
});
document.addEventListener('dragend', () => {
  state.dragging = false;
  renderCanvas();
});
document.addEventListener('dragover', (e) => {
  if (!state.dragging) return;
  if (e.target.closest('#canvasViewport')) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});
document.addEventListener('drop', (e) => {
  if (!state.dragging) return;
  if (!e.target.closest('#canvasViewport')) return;
  e.preventDefault();
  const id = e.dataTransfer.getData('application/x-dsh-session');
  state.dragging = false;
  renderCanvas();
  if (id) importSession(id);
});

/* row click = open session (mirrors DSH) */
document.addEventListener('click', (e) => {
  if (e.target.closest('button, #sessionMenu, .modal')) return;
  const row = findRow(e.target);
  if (!row) return;
  showToast(`打开会话「${SESSIONS[row.dataset.session].title}」（原型）`);
});

/* ---------------- boot ---------------- */

function boot() {
  const params = new URLSearchParams(location.search);
  state.touch = params.get('touch') === '1';
  state.matrix = params.get('matrix') === '1';
  state.query = params.get('query') || '';
  render();

  const menuId = params.get('menu');
  if (menuId && SESSIONS[menuId]) {
    requestAnimationFrame(() => {
      const row = $(`.session-row[data-session="${menuId}"]`);
      const r = row?.getBoundingClientRect();
      openMenu(menuId,
        r ? Math.max(8, Math.min(r.right - 160, innerWidth - 240)) : 180,
        r ? r.bottom + 4 : 240);
    });
  }
}

boot();
