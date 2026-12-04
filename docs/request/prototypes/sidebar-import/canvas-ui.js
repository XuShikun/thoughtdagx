/* PROTOTYPE — sidebar + canvas shell. Ticket #12. Not production code. */

/* ---------------- sidebar ---------------- */

function renderSidebar() {
  const parts = [];
  parts.push(`
    <div class="sidebar-brand">
      <span class="brand-mark">TD</span>
      <span class="brand-name">工作区</span>
      <button class="icon-btn brand-more" data-action="section-menu" title="更多">${icon('more')}</button>
    </div>
    <button class="sidebar-new" data-action="new-session">
      ${icon('plus')}<span>新建会话</span><kbd class="shortcut">⌘N</kbd>
    </button>
    <div class="sidebar-search">
      ${icon('search')}<input data-input="sidebar-search" placeholder="搜索会话"
        value="${esc(state.query || '')}" autocomplete="off" />
    </div>
    <div class="side-section">
      <span class="side-section-label">工作区</span>
      <span class="spacer"></span>
      ${state.variant === 'C' ? `
        <button class="icon-btn ${state.selectMode ? 'on' : ''}" data-action="toggle-select-mode"
          title="${state.selectMode ? '退出多选' : '多选会话'}">${icon('check')}</button>` : ''}
      <button class="icon-btn" data-action="section-menu" title="更多">${icon('more')}</button>
    </div>
    <div class="side-scroll">`);

  for (const ws of WORKSPACES) {
    const ids = state.wsSessions[ws.id] || [];
    if (!ids.length) continue;
    parts.push(`
      <div class="ws-group">
        <div class="ws-head">
          ${icon('chevron', 'chev')}${icon('folder', 'folder')}
          <span class="ws-name">${esc(ws.name)}</span>
          <span class="ws-path">${esc(ws.path)}</span>
          <span class="spacer"></span>
          <span class="row-actions">
            <button class="icon-btn" data-action="ws-menu" data-ws="${ws.id}" title="工作区操作">${icon('more')}</button>
          </span>
        </div>
        ${ids.map(id => sessionRowHtml(id)).join('')}
      </div>`);
  }
  parts.push(`</div>`);

  if (state.variant === 'C' && state.selectMode) {
    const count = state.selected.size;
    parts.push(`
      <div class="selectbar">
        <span class="count">已选 ${count} 个会话</span>
        <button class="btn ghost small" data-action="select-all">全选</button>
        <button class="btn primary small" data-action="open-sheet" ${count ? '' : 'disabled'}>导入…</button>
      </div>`);
  }

  parts.push(`
    <div class="sidebar-foot">
      <span class="avatar"></span><span>本地工作区</span>
      <span class="spacer"></span>
      <button class="icon-btn" data-action="foot-menu" title="设置">${icon('more')}</button>
    </div>`);

  $('#sidebar').innerHTML = parts.join('');
  applySidebarFilter(state.query || '');
}

function sessionRowHtml(id) {
  const s = state.sessions[id];
  if (!s) return '';
  const st = sessionState(id);
  const selected = state.selected.has(id);
  const selectable = state.variant === 'C' && state.selectMode;

  let leading = '<span class="leading"></span>';
  if (selectable) {
    leading = `<span class="leading"><span class="checkbox ${selected ? 'on' : ''}"
      data-action="toggle-select" data-session="${id}">${selected ? icon('check') : ''}</span></span>`;
  } else if (state.variant === 'A' || state.variant === 'B') {
    leading = `<span class="leading"><span class="grip" title="拖到画布">${icon('grip')}</span></span>`;
  }

  const badges = sessionBadges(s, st);
  const locate = hasFrameOnCanvas(id)
    ? `<button class="icon-btn row-locate" data-action="focus-frame" data-session="${id}"
        title="在画布中定位">${icon('canvas')}</button>`
    : '';
  const actions = [
    `<button class="icon-btn" data-action="session-menu" data-session="${id}" title="更多">${icon('more')}</button>`,
  ];

  const classes = [
    'session-row',
    selected ? 'is-selected' : '',
    st.key === 'on-canvas' ? 'is-current' : '',
    selectable ? 'is-selectable' : '',
  ].filter(Boolean).join(' ');

  return `<div class="${classes}" data-session="${id}" data-title="${esc(s.title.toLowerCase())}"
    ${['A', 'B'].includes(state.variant) ? `draggable="true" data-drag-session="${id}"` : ''}>
    ${leading}
    <span class="session-title">${esc(s.title)}</span>
    <span class="session-badges">${badges}</span>
    <span class="session-meta">${esc(s.updated)}</span>
    ${locate}
    <span class="row-actions">${actions.join('')}</span>
  </div>`;
}

function hasFrameOnCanvas(sessionId) {
  return state.frames.some(f => f.sessionId === sessionId && !f.stale);
}

function sessionBadges(s, st) {
  const out = [];
  if (st.key === 'home-elsewhere') out.push(`<span title="归属画布：${esc(canvasName(st.home))}">${icon('link')}</span>`);
  else if (s.diverged) out.push(`<span title="源会话已有外部追加">${icon('warn')}</span>`);
  else if (s.locked) out.push(`<span title="只读快照">${icon('lock')}</span>`);
  else if (s.running) out.push('<span class="badge-dot running" title="运行中"></span>');
  if (s.origin === 'imported') out.push(`<span title="由外部 CLI 接管">${icon('ext')}</span>`);
  return out.join('');
}

function applySidebarFilter(q) {
  const needle = (q || '').trim().toLowerCase();
  $$('#sidebar .session-row').forEach(row => {
    row.style.display = !needle || (row.dataset.title || '').includes(needle) ? '' : 'none';
  });
  $$('#sidebar .ws-group').forEach(group => {
    const any = $$('.session-row', group).some(row => row.style.display !== 'none');
    group.style.display = any ? '' : 'none';
  });
}

/* ---------------- canvas ---------------- */

function renderCanvasTop() {
  const parts = [];
  parts.push(`<div class="canvas-id">${icon('canvas')}<span>${CURRENT_CANVAS.name}</span><span class="muted">画布</span></div>`);
  parts.push(`<span class="chip">${state.frames.length} 个分区</span>`);
  parts.push('<span class="spacer"></span>');

  if (state.variant === 'B') {
    parts.push(`<button class="btn primary" data-action="open-palette">${icon('import')}导入会话…</button>`);
    parts.push(`<span class="legend">或把侧边栏会话拖进来</span>`);
  } else if (state.variant === 'A') {
    parts.push(`<span class="legend">从会话「更多」菜单导入，或把会话拖进画布</span>`);
  } else {
    parts.push(`<span class="legend">在侧边栏开启多选后批量导入</span>`);
  }
  parts.push(`<div class="legend"><span><i></i>会话内轮次</span><span><i class="dashed"></i>只读链接</span></div>`);
  $('#canvasTop').innerHTML = parts.join('');
}

function renderFrames() {
  $('#frameLayer').innerHTML = state.frames.map(frameHtml).join('');
  requestAnimationFrame(drawEdges);
}

function frameHtml(f) {
  const s = f.sessionId ? state.sessions[f.sessionId] : null;
  const kindClass = f.kind === 'locked' ? 'state-locked'
    : f.kind === 'link' ? 'state-link'
    : f.stale ? 'state-stale' : '';

  let chip;
  if (f.stale) chip = `<span class="chip">已被 g${f.stale} 取代</span>`;
  else if (f.kind === 'locked') chip = `<span class="chip warn">${icon('lock')}只读快照</span>`;
  else if (f.kind === 'link') chip = `<span class="chip accent">${icon('link')}只读链接</span>`;
  else if (f.kind === 'native') chip = `<span class="chip violet">画布对话</span>`;
  else if (s?.running) chip = `<span class="chip accent">运行中</span>`;
  else chip = `<span class="chip green">可写</span>`;

  const sub = [];
  sub.push(`<span>${esc(f.meta || '')}</span>`);
  if (s?.origin === 'imported') {
    sub.push('<span class="sep">·</span>');
    sub.push(`<span>外部接管 · g${generationOf(s)}</span>`);
  }

  const banners = [];
  if (f.stale) {
    banners.push(`<div class="frame-banner stale-banner">${icon('warn')}
      <div class="banner-body">这份投影属于旧代际，不再跟随源会话。
        <div class="banner-actions"><button class="btn small" data-action="focus-newer" data-session="${f.sessionId}">定位新代际</button></div>
      </div></div>`);
  } else if (s?.diverged) {
    banners.push(`<div class="frame-banner">${icon('warn')}
      <div class="banner-body">源会话已有外部追加，写入已阻塞。
        <div class="banner-actions">
          <button class="btn small primary" data-action="reimport" data-session="${f.sessionId}">重新导入为 g${generationOf(s) + 1}</button>
          <button class="btn small ghost" data-action="ignore-divergence" data-session="${f.sessionId}">忽略外部轮次</button>
        </div>
      </div></div>`);
  } else if (f.kind === 'locked') {
    banners.push(`<div class="frame-banner">${icon('lock')}
      <div class="banner-body">只读快照 · 源会话可能仍被另一个进程写入。
        <div class="banner-actions"><button class="btn small" data-action="recheck" data-session="${f.sessionId}">重新检查并接管</button></div>
      </div></div>`);
  } else if (f.kind === 'link') {
    banners.push(`<div class="frame-banner link-banner">${icon('link')}
      <div class="banner-body">只读链接 · 归属画布「${esc(canvasName(f.homeCanvas || 'canvas-lit'))}」。
        <div class="banner-actions"><button class="btn small ghost" data-action="open-home" data-canvas="${f.homeCanvas || 'canvas-lit'}">打开归属画布</button></div>
      </div></div>`);
  }

  const sourceTurns = s ? turnsFor(s) : (f.turns || []);
  const total = s ? s.turns : sourceTurns.length;
  const shown = sourceTurns.slice(0, 3);
  const turnHtml = shown.map((t, i) => `
    <div class="turn">
      <span class="turn-no">${i + 1}</span>
      <div><div class="turn-q">${esc(t[0])}</div><div class="turn-a">${esc(t[1])}</div></div>
    </div>`).join('');
  const more = total > shown.length
    ? `<div class="turn more">+ ${total - shown.length} 轮</div>` : '';

  return `<section class="frame ${kindClass} ${f.isNew ? 'is-new' : ''}"
      data-frame="${f.id}" style="left:${f.x}px;top:${f.y}px">
    <div class="frame-head">
      <span class="dot"></span>
      <span class="frame-title">${esc(f.title)}</span>
      ${chip}
    </div>
    <div class="frame-sub">${sub.join('')}</div>
    ${banners.join('')}
    <div class="turn-stack">${turnHtml}${more}</div>
  </section>`;
}

function drawEdges() {
  const world = $('#canvasWorld');
  const svg = $('#edgeLayer');
  if (!world || !svg) return;
  const wr = world.getBoundingClientRect();
  const paths = [];
  for (const f of state.frames) {
    if (!f.parentSessionId) continue;
    if (f.kind === 'link' || f.stale) continue;
    const parentFrame = state.frames.find(x => x.sessionId === f.parentSessionId && !x.stale);
    if (!parentFrame) continue;
    const a = document.querySelector(`[data-frame="${parentFrame.id}"]`);
    const b = document.querySelector(`[data-frame="${f.id}"]`);
    if (!a || !b) continue;
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    const x1 = ar.right - wr.left;
    const y1 = ar.top - wr.top + 30;
    const x2 = br.left - wr.left;
    const y2 = br.top - wr.top + 30;
    const mx = (x1 + x2) / 2;
    paths.push(`<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}"
      fill="none" stroke="#8a97ab" stroke-width="1.6"/>`);
    paths.push(`<circle cx="${x2}" cy="${y2}" r="2.6" fill="#8a97ab"/>`);
  }
  svg.innerHTML = paths.join('');
}

function nextFramePos() {
  const placed = state.frames.filter(f => f.y >= 500).length;
  return {
    x: 80 + (placed % 2) * 340,
    y: 520 + Math.floor(placed / 2) * 360,
  };
}

function addFrameForSession(session, kind, parentSessionId) {
  const pos = nextFramePos();
  const frame = {
    id: `f-${session.id}-${++state.frameSeq}`,
    sessionId: session.id,
    title: session.title,
    kind,
    x: pos.x,
    y: pos.y,
    meta: `${session.turns} 轮 · 刚刚`,
    homeCanvas: CURRENT_CANVAS.id,
    parentSessionId: parentSessionId || null,
    isNew: true,
  };
  state.frames.push(frame);
  return frame;
}

function renderDropHint() {
  const viewport = $('#canvasViewport');
  const old = viewport.querySelector('.canvas-drop-hint');
  if (old) old.remove();
  if (!state.dropHint) return;
  const hint = document.createElement('div');
  hint.className = 'canvas-drop-hint';
  hint.textContent = state.variant === 'B' ? '松手：打开导入预览' : '松手：打开导入向导';
  viewport.appendChild(hint);
}

/* ---------------- prototype bar ---------------- */

function renderProtobar() {
  $('#variantLabel').textContent = VARIANTS.find(v => v.id === state.variant)?.label || '';
  $('#scenarioChips').innerHTML = SCENARIOS.map(s =>
    `<button class="proto-scenario ${s.id === state.scenario ? 'on' : ''}"
      data-action="scenario" data-scenario="${s.id}">${s.label}</button>`).join('');
}

/* ---------------- context menu ---------------- */

function menuItem({ label, iconName, action, data = {}, shortcut }) {
  const attrs = Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ');
  return `<button class="menu-item" data-action="${action}" ${attrs}>
    ${iconName ? icon(iconName) : '<span style="width:16px"></span>'}
    <span>${esc(label)}</span>
    ${shortcut ? `<span class="shortcut">${esc(shortcut)}</span>` : ''}
  </button>`;
}

function openSessionMenu(id, x, y) {
  const s = state.sessions[id];
  if (!s) return;
  const st = sessionState(id);
  const items = [];
  if (state.variant === 'B') {
    items.push(menuItem({ label: '用命令面板导入…', iconName: 'import', action: 'palette-with', data: { session: id } }));
  } else {
    items.push(menuItem({ label: '导入会话…', iconName: 'import', action: 'import-session', data: { session: id } }));
  }
  if (st.key === 'home-elsewhere') {
    items.push(menuItem({ label: `打开归属画布「${canvasName(st.home)}」`, iconName: 'link', action: 'open-home', data: { canvas: st.home } }));
  }
  items.push(menuItem({ label: '在侧边栏打开', iconName: 'chevron', action: 'open-sidebar', data: { session: id } }));
  if (s.locked) {
    items.push({ sep: true });
    items.push(menuItem({ label: '重新检查并接管', iconName: 'lock', action: 'recheck', data: { session: id } }));
  }
  items.push({ sep: true });
  items.push(menuItem({ label: '复制会话 ID', iconName: null, action: 'copy-id', data: { session: id } }));
  showMenu(x, y, items);
}

function openWsMenu(wsId, x, y) {
  const items = [
    menuItem({ label: '导入外部会话…', iconName: 'ext', action: 'import-external', data: { ws: wsId } }),
    menuItem({ label: '在此工作区新建会话', iconName: 'plus', action: 'new-session-ws', data: { ws: wsId } }),
    { sep: true },
    menuItem({ label: '工作区设置', iconName: null, action: 'ws-settings', data: { ws: wsId } }),
  ];
  showMenu(x, y, items);
}

function openSectionMenu(x, y) {
  const items = [
    menuItem({ label: '导入外部会话…', iconName: 'ext', action: 'import-external' }),
    menuItem({ label: '新建工作区', iconName: 'plus', action: 'new-ws' }),
  ];
  showMenu(x, y, items);
}

function showMenu(x, y, items) {
  state.menu = { x, y, items };
  renderMenu();
}

function renderMenu() {
  const root = $('#menuRoot');
  if (!state.menu) { root.innerHTML = ''; return; }
  const { x, y, items } = state.menu;
  const html = items.map(item => item.sep ? '<div class="menu-sep"></div>' : item).join('');
  root.innerHTML = `<div class="menu" style="left:${x}px;top:${y}px">${html}</div>`;
  const menu = root.querySelector('.menu');
  if (!menu) return;
  const rect = menu.getBoundingClientRect();
  const nx = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const ny = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${nx}px`;
  menu.style.top = `${ny}px`;
}

function closeMenu() {
  state.menu = null;
  $('#menuRoot').innerHTML = '';
}

/* ---------------- small actions ---------------- */

let toastTimer = null;
function showToast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
}

function recheckSession(id) {
  const s = state.sessions[id];
  if (!s) return;
  s.locked = null;
  state.frames.forEach(f => {
    if (f.sessionId === id && f.kind === 'locked') { f.kind = 'owned'; f.isNew = true; }
  });
  closeMenu();
  render();
  showToast('已确认源会话空闲，已接管为可写会话');
}

function ignoreDivergence(id) {
  const s = state.sessions[id];
  if (!s) return;
  s.diverged = null;
  const ext = externalList().find(e => e.imported?.sessionId === id);
  if (ext) ext.diverged = false;
  render();
  showToast('已忽略外部追加；继续以当前代际写入');
}

function focusFrames(ids) {
  state.dialog = null;
  closeMenu();
  state.frames.forEach(f => { f.isNew = ids.includes(f.sessionId); });
  render();
  const el = document.querySelector('.frame.is-new');
  if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
}

function focusFrameOf(sessionId) {
  closeMenu();
  state.frames.forEach(f => { f.isNew = f.sessionId === sessionId; });
  render();
  const el = document.querySelector('.frame.is-new');
  if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
}

function openSidebarView(id) {
  const s = state.sessions[id];
  state.dialog = null;
  closeMenu();
  render();
  showToast(`已在侧边栏打开「${s ? s.title : '会话'}」`);
}

function openHomeCanvas(canvasId) {
  state.dialog = null;
  closeMenu();
  render();
  showToast(`已切换到归属画布「${canvasName(canvasId)}」`);
}

function toggleSelectMode() {
  state.selectMode = !state.selectMode;
  if (!state.selectMode) state.selected.clear();
  render();
}

function toggleSelect(id) {
  if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  render();
}

function selectAllSessions() {
  state.selected.clear();
  for (const ids of Object.values(state.wsSessions)) ids.forEach(id => state.selected.add(id));
  render();
}
