/* PROTOTYPE — variant B palette and variant C sheet. Ticket #12. */

/* ---------------- shared selection → plans ---------------- */

function orderedSessionIds(d) {
  const ids = [];
  const seen = new Set();
  const add = id => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const id of d.sessSelected) {
    if (d.includeAncestors) ancestorChain(id).forEach(a => add(a.id));
    add(id);
  }
  return ids;
}

function dialogPlans(d) {
  if (d.mode === 'external') {
    return [...d.extSelected].map(id => planExternal(state.external[id]));
  }
  return orderedSessionIds(d)
    .map(id => state.sessions[id])
    .filter(Boolean)
    .map(s => planSession(s, d));
}

function dialogImportLabel(d, plans) {
  return importActionLabel(d, plans);
}

function dialogReady(d, plans) {
  if (!plans.length || !plans.some(p => p.mode !== 'blocked')) return false;
  if (d.mode === 'external' && !d.ack) return false;
  return true;
}

function runDialogImport(d) {
  const plans = dialogPlans(d);
  if (!dialogReady(d, plans)) return;
  const { items, importedIds, focusId } = executePlans(plans);
  d.result = items;
  d.importedIds = importedIds;
  d.focusId = focusId;
  render();
  announceImport(focusId, importedIds);
}

/* ---------------- variant B: palette ---------------- */

function openPalette(opts = {}) {
  closeMenu();
  state.dialog = {
    kind: 'palette', mode: 'sessions',
    sessSelected: new Set(opts.sessionId ? [opts.sessionId] : []),
    extSelected: new Set(),
    includeAncestors: true, search: '', ack: false,
    resolutions: {}, result: null, importedIds: [], focusId: null,
    dropPos: opts.dropPos || null,
  };
  render();
}

function renderPalette(d) {
  if (d.result) return renderPaletteResult(d);

  const plans = dialogPlans(d);
  const tabs = d.mode === 'sessions'
    ? `<button class="tab on" data-action="palette-tab" data-mode="sessions">侧边栏会话</button>
       <button class="tab" data-action="palette-tab" data-mode="external">${icon('ext')}外部 CLI 会话</button>`
    : `<button class="tab" data-action="palette-tab" data-mode="sessions">侧边栏会话</button>
       <button class="tab on" data-action="palette-tab" data-mode="external">${icon('ext')}外部 CLI 会话</button>`;

  return `<div class="palette-backdrop">
    <div class="palette" role="dialog" aria-modal="true">
      <div class="palette-search">
        ${icon('search')}
        <input data-input="palette-search" placeholder="${d.mode === 'sessions' ? '搜索侧边栏会话…' : '搜索外部会话…'}"
          value="${esc(d.search)}" autocomplete="off" />
        <kbd>esc</kbd>
      </div>
      <div class="palette-tabs">${tabs}</div>
      <div class="palette-main">
        <div class="palette-list-wrap">
          ${d.mode === 'sessions' ? paletteSessionsTools(d) : paletteExternalTools()}
          <div class="palette-list">
            ${d.mode === 'sessions' ? paletteSessionsList(d) : paletteExternalList(d)}
          </div>
        </div>
        <div class="palette-preview">${palettePreview(d, plans)}</div>
      </div>
    </div>
  </div>`;
}

function paletteSessionsTools(d) {
  const count = d.sessSelected.size;
  return `<div class="palette-tools">
    <label class="toggle"><input type="checkbox" data-change="include-ancestors"
      ${d.includeAncestors ? 'checked' : ''} />自动包含上游会话</label>
    <span class="spacer"></span>
    <span>${count ? `已选 ${count} 个` : '多选会话后导入'}</span>
  </div>`;
}

function paletteExternalTools() {
  return `<div class="palette-tools">
    <span>${icon('ext')} 扫描本机外部 CLI 会话</span>
    <span class="spacer"></span>
    <span>导入即接管</span>
  </div>`;
}

function paletteSessionsList(d) {
  const needle = d.search.trim().toLowerCase();
  const ordered = orderedSessionIds(d);
  const autoIds = new Set(ordered.filter(id => !d.sessSelected.has(id)));
  const groups = WORKSPACES.map(ws => ({
    ws,
    ids: (state.wsSessions[ws.id] || []).filter(id => {
      const s = state.sessions[id];
      return s && (!needle || s.title.toLowerCase().includes(needle));
    }),
  })).filter(g => g.ids.length);

  if (!groups.length) {
    return '<div class="palette-empty">没有匹配的侧边栏会话。</div>';
  }
  return groups.map(group => `
    <div class="pal-group">
      <div class="palette-group-label">${esc(group.ws.name)} · ${esc(group.ws.path)}</div>
      ${group.ids.map(id => paletteSessionRow(id, d, autoIds.has(id))).join('')}
    </div>`).join('');
}

function paletteSessionRow(id, d, auto) {
  const s = state.sessions[id];
  const st = sessionState(id);
  const on = d.sessSelected.has(id) || auto;
  return `<button class="pal-row ${on ? 'on' : ''}" data-action="palette-row" data-session="${id}"
      data-title="${esc(s.title.toLowerCase())}">
    <span class="checkbox ${on ? 'on' : ''}">${on ? icon('check') : ''}</span>
    <span class="pal-main">
      <span class="pal-title">${esc(s.title)}</span>
      <span class="pal-meta"><span>${s.turns} 轮</span><span class="sep">·</span><span>${esc(s.updated)}</span>
        ${auto ? '<span class="sep">·</span><span>随上游带入</span>' : ''}</span>
    </span>
    ${statusChip(st)}
  </button>`;
}

function paletteExternalList(d) {
  if (d.scanning) return scanningHtml();
  const needle = d.search.trim().toLowerCase();
  const groups = externalGroups().map(group => ({
    ...group,
    items: group.items.filter(ext => !needle || ext.title.toLowerCase().includes(needle)),
  })).filter(group => group.items.length);

  if (!groups.length) {
    return '<div class="palette-empty">没有匹配的外部会话。<br/>换一个工作区，或先在 DSH 中注册目录。</div>';
  }
  return groups.map(group => `
    <div class="pal-group">
      <div class="palette-group-label">${esc(group.label)}</div>
      ${group.items.map(ext => {
        const on = d.extSelected.has(ext.id);
        const st = externalState(ext);
        return `<button class="pal-row ${on ? 'on' : ''}" data-action="palette-ext" data-ext="${ext.id}"
            data-title="${esc(ext.title.toLowerCase())}">
          <span class="checkbox ${on ? 'on' : ''}">${on ? icon('check') : ''}</span>
          <span class="pal-main">
            <span class="pal-title">${esc(ext.title)}</span>
            <span class="pal-meta"><span>${ext.messages} 条消息</span><span class="sep">·</span>
              <span>${esc(ext.updated)}</span><span class="sep">·</span><span>${externalIdle(ext)}</span></span>
          </span>
          ${statusChip(st)}
        </button>`;
      }).join('')}
    </div>`).join('');
}

function palettePreview(d, plans) {
  const conflicts = plans.filter(p => p.conflict && p.conflict !== 'on-canvas');
  const conflictText = !plans.length
    ? '从左侧选择会话，预览会显示最终导入范围。'
    : conflicts.length
      ? conflicts.slice(0, 2).map(p => p.note).join(' ')
      : '无冲突：会直接放到当前画布。';

  const tree = plans.length ? `
    <div class="preview-label">将导入</div>
    <div class="preview-tree">
      ${plans.map(p => `<div class="tree-row ${p.kind === 'session' && p.sessionId === d.sessSelected.values().next().value ? 'self' : ''}">
        <span class="tree-title">${esc(p.title)}</span>
        ${statusChip({ label: p.status, tone: p.tone })}
      </div>`).join('')}
    </div>` : '';

  return `
    ${tree}
    <div>
      <div class="preview-label">冲突</div>
      <div class="preview-conflict ${conflicts.length ? '' : 'ok'}" style="margin-top:6px">${esc(conflictText)}</div>
    </div>
    ${d.mode === 'external' ? `
      <div class="preview-conflict">接管，不是同步：会创建新会话并接管后续写入；原 CLI 请保持关闭。</div>
      <label class="toggle"><input type="checkbox" data-change="ack" ${d.ack ? 'checked' : ''} />
        我了解这是接管</label>
    ` : ''}
    <div class="preview-foot">
      <button class="btn primary" data-action="palette-import"
        ${dialogReady(d, plans) ? '' : 'disabled'}>${dialogImportLabel(d, plans)}</button>
      <button class="btn ghost" data-action="dialog-close">取消</button>
    </div>`;
}

function renderPaletteResult(d) {
  return `<div class="palette-backdrop">
    <div class="palette" role="dialog" aria-modal="true">
      <div class="palette-search">
        <span class="head-icon" style="width:26px;height:26px;border-radius:8px;background:var(--green-soft);color:#16803c;display:grid;place-items:center">${icon('check')}</span>
        <input value="导入完成" readonly />
        <kbd>esc</kbd>
      </div>
      <div class="palette-main" style="display:block;overflow-y:auto;padding:14px">
        <div class="result-list">${d.result.map(resultRowHtml).join('')}</div>
      </div>
      <div class="modal-foot">
        <button class="btn ${resultCanFocus(d) ? 'ghost' : 'primary'}" data-action="dialog-close">完成</button>
        <span class="spacer"></span>
        ${d.focusId ? `<button class="btn ghost" data-action="open-sidebar" data-session="${d.focusId}">在侧边栏打开</button>` : ''}
        ${resultCanFocus(d) ? '<button class="btn primary" data-action="open-canvas-result">在画布中打开</button>' : ''}
      </div>
    </div>
  </div>`;
}

/* ---------------- variant C: sheet ---------------- */

function openSheet() {
  closeMenu();
  state.dialog = {
    kind: 'sheet', mode: 'sessions',
    sessSelected: new Set(state.selected),
    extSelected: new Set(),
    includeAncestors: true, ack: false,
    resolutions: {}, result: null, importedIds: [], focusId: null,
  };
  render();
}

function renderSheet(d) {
  const plans = dialogPlans(d);
  const tabs = `
    <div class="palette-tabs">
      <button class="tab ${d.mode === 'sessions' ? 'on' : ''}" data-action="sheet-tab" data-mode="sessions">侧边栏会话</button>
      <button class="tab ${d.mode === 'external' ? 'on' : ''}" data-action="sheet-tab" data-mode="external">${icon('ext')}外部 CLI 会话</button>
    </div>`;

  return `<div class="modal-backdrop">
    <div class="modal sheet" role="dialog" aria-modal="true">
      <div class="modal-head">
        <span class="head-icon">${icon('import')}</span>
        <div class="modal-head-text">
          <h2 class="modal-title">导入到画布</h2>
          <p class="modal-sub">${d.mode === 'external' ? '接管外部 CLI 会话：一次性带入，之后只在新会话中写入' : `${CURRENT_CANVAS.name} · ${SUMMARY_NOTE}`}</p>
        </div>
        <button class="icon-btn" data-action="dialog-close" title="关闭">${icon('close')}</button>
      </div>
      ${d.result ? renderSheetResult(d) : `
        ${tabs}
        <div class="sheet-grid">
          <div class="sheet-col scope">${sheetScope(d)}</div>
          <div class="sheet-col conflicts">${sheetConflicts(d, plans)}</div>
          <div class="sheet-col target sheet-target">${sheetTarget(d, plans)}</div>
        </div>
        <div class="sheet-foot">
          <button class="btn ghost" data-action="dialog-close">取消</button>
          <span class="spacer"></span>
          <span class="summary">${summaryText(plans)}</span>
          <button class="btn primary" data-action="sheet-import"
            ${dialogReady(d, plans) ? '' : 'disabled'}>${dialogImportLabel(d, plans)}</button>
        </div>`}
    </div>
  </div>`;
}

const SUMMARY_NOTE = '选择一个或多个会话，处理冲突后导入';

function sheetScope(d) {
  const head = `<div class="sheet-col-head">
    <span class="label">范围</span><span class="spacer"></span>
    ${d.mode === 'sessions' ? `<label class="toggle"><input type="checkbox" data-change="include-ancestors"
      ${d.includeAncestors ? 'checked' : ''} />含上游</label>` : ''}
  </div>`;

  if (d.mode === 'external') {
    if (d.scanning) return head + scanningHtml();
    const groups = externalGroups();
    return head + `<div class="scope-tree">${groups.map(group => `
      <div class="palette-group-label">${esc(group.label)}</div>
      ${group.items.map(ext => {
        const on = d.extSelected.has(ext.id);
        const st = externalState(ext);
        return `<div class="tree-row" data-action="sheet-toggle-ext" data-ext="${ext.id}" style="cursor:pointer">
          <span class="leading"><span class="checkbox ${on ? 'on' : ''}">${on ? icon('check') : ''}</span></span>
          <span class="tree-title">${esc(ext.title)}</span>
          ${statusChip(st)}
        </div>`;
      }).join('')}`).join('')}</div>`;
  }

  const auto = new Set(orderedSessionIds(d).filter(id => !d.sessSelected.has(id)));
  const rows = [];
  for (const ws of WORKSPACES) {
    const ids = state.wsSessions[ws.id] || [];
    if (!ids.length) continue;
    rows.push(`<div class="palette-group-label">${esc(ws.name)}</div>`);
    for (const id of ids) {
      const s = state.sessions[id];
      if (!s) continue;
      const direct = d.sessSelected.has(id);
      const included = direct || auto.has(id);
      const st = sessionState(id);
      rows.push(`<div class="tree-row" data-action="sheet-toggle-session" data-session="${id}" style="cursor:pointer">
        <span class="leading"><span class="checkbox ${included ? 'on' : ''}">${included ? icon('check') : ''}</span></span>
        <span class="tree-title">${esc(s.title)}</span>
        ${auto.has(id) ? '<span class="chip">上游</span>' : ''}
        ${statusChip(st)}
      </div>`);
    }
  }
  return head + `<div class="scope-tree">${rows.join('') || '<div class="sheet-empty">没有会话</div>'}</div>`;
}

function sheetConflicts(d, plans) {
  const head = '<div class="sheet-col-head"><span class="label">冲突与处理</span></div>';
  if (!plans.length) {
    return head + '<div class="sheet-empty">从左侧选择会话后，这里会列出归属、锁定与分叉处理。</div>';
  }
  const cards = plans.map(p => {
    if (!p.conflict || p.conflict === 'on-canvas') {
      return `<div class="conflict-card">
        <div class="conflict-title">${esc(p.title)} ${statusChip({ label: p.status, tone: p.tone })}</div>
        <div class="conflict-body">${esc(p.note || '无冲突，可直接导入。')}</div>
      </div>`;
    }
    if (p.conflict === 'home') {
      const res = p.resolution || 'link';
      const running = state.sessions[p.sessionId]?.running;
      return `<div class="conflict-card warn">
        <div class="conflict-title">${esc(p.title)} ${statusChip({ label: p.status, tone: p.tone })}</div>
        <div class="conflict-body">${esc(p.note)}</div>
        <div class="conflict-actions">
          <button class="btn small ${res === 'link' ? 'primary' : ''}" data-action="sheet-resolution"
            data-session="${p.sessionId}" data-value="link">只读链接</button>
          <button class="btn small ${res === 'open-home' ? 'primary' : ''}" data-action="sheet-resolution"
            data-session="${p.sessionId}" data-value="open-home">打开归属画布</button>
          <button class="btn small ${res === 'migrate' ? 'primary' : ''}" data-action="sheet-resolution"
            data-session="${p.sessionId}" data-value="migrate" ${running ? 'disabled' : ''}>迁移归属</button>
        </div>
      </div>`;
    }
    if (p.conflict === 'workspace') {
      return `<div class="conflict-card danger">
        <div class="conflict-title">${esc(p.title)} ${statusChip({ label: p.status, tone: p.tone })}</div>
        <div class="conflict-body">${esc(p.reason)}</div>
        <div class="conflict-actions">
          <button class="btn small" data-action="explain-workspace">如何注册工作区？</button>
        </div>
      </div>`;
    }
    if (p.conflict === 'takeover') {
      return `<div class="conflict-card">
        <div class="conflict-title">${esc(p.title)} ${statusChip({ label: p.status, tone: p.tone })}</div>
        <div class="conflict-body">接管，不是同步：会创建新会话并接管后续写入。原 CLI 请保持关闭。</div>
      </div>`;
    }
    return `<div class="conflict-card ${p.conflict === 'locked' || p.conflict === 'diverged' ? 'warn' : ''}">
      <div class="conflict-title">${esc(p.title)} ${statusChip({ label: p.status, tone: p.tone })}</div>
      <div class="conflict-body">${esc(p.note)}</div>
    </div>`;
  });
  return head + cards.join('');
}

function sheetTarget(d, plans) {
  const head = '<div class="sheet-col-head"><span class="label">目标与摘要</span></div>';
  const externalAck = d.mode === 'external' ? `
    <div class="callout info" style="margin-top:0">
      ${icon('ext')}
      <div>导入会接管原 CLI 会话；原 CLI 请勿同时打开。
        <label class="ack"><input type="checkbox" data-change="ack" ${d.ack ? 'checked' : ''} />
          我了解这是接管</label>
      </div>
    </div>` : '';

  return `${head}
    <div class="field">
      <span class="field-label">归属画布</span>
      <div class="tree-row self" style="border:1px solid var(--border);border-radius:8px;padding:7px 8px">
        ${icon('canvas')}<span class="tree-title">${CURRENT_CANVAS.name}</span>
        <span class="chip accent">当前</span>
      </div>
    </div>
    ${externalAck}
    <div class="sheet-summary">
      ${summaryText(plans)}<br/>
      其他画布将只显示只读链接；导入后可在画布中继续该会话。
    </div>`;
}

function renderSheetResult(d) {
  return `<div class="modal-body" style="padding-top:14px">
      <div class="result-list">${d.result.map(resultRowHtml).join('')}</div>
    </div>
    <div class="sheet-foot">
      <button class="btn ${resultCanFocus(d) ? 'ghost' : 'primary'}" data-action="dialog-close">完成</button>
      <span class="spacer"></span>
      ${d.focusId ? `<button class="btn ghost" data-action="open-sidebar" data-session="${d.focusId}">在侧边栏打开</button>` : ''}
      ${resultCanFocus(d) ? '<button class="btn primary" data-action="open-canvas-result">在画布中打开</button>' : ''}
    </div>`;
}

/* ---------------- interactions ---------------- */

function setPaletteMode(mode) {
  const d = state.dialog;
  if (!d) return;
  d.mode = mode;
  d.search = '';
  if (mode === 'external') {
    d.scanning = true;
    render();
    startScan(d);
  } else {
    d.scanning = false;
    render();
  }
  const input = $('[data-input="palette-search"]');
  if (input) input.focus();
}

function togglePaletteSession(id) {
  const d = state.dialog;
  if (!d) return;
  if (d.sessSelected.has(id)) d.sessSelected.delete(id);
  else d.sessSelected.add(id);
  render();
}

function togglePaletteExternal(id) {
  const d = state.dialog;
  if (!d) return;
  if (d.extSelected.has(id)) d.extSelected.delete(id);
  else d.extSelected.add(id);
  render();
}

function toggleSheetSession(id) {
  const d = state.dialog;
  if (!d) return;
  if (d.sessSelected.has(id)) d.sessSelected.delete(id);
  else d.sessSelected.add(id);
  render();
}

function toggleSheetExternal(id) {
  const d = state.dialog;
  if (!d) return;
  if (d.extSelected.has(id)) d.extSelected.delete(id);
  else d.extSelected.add(id);
  render();
}

function setIncludeAncestors(checked) {
  const d = state.dialog;
  if (!d) return;
  d.includeAncestors = checked;
  render();
}

function setSheetMode(mode) {
  const d = state.dialog;
  if (!d) return;
  d.mode = mode;
  if (mode === 'external') {
    d.scanning = true;
    render();
    startScan(d);
  } else {
    d.scanning = false;
    render();
  }
}

function setSheetResolution(sessionId, value) {
  setResolution(sessionId, value);
}

function runPaletteImport() {
  if (state.dialog?.kind === 'palette') runDialogImport(state.dialog);
}

function runSheetImport() {
  if (state.dialog?.kind === 'sheet') runDialogImport(state.dialog);
}

function applyPaletteFilter(q) {
  const needle = q.trim().toLowerCase();
  $$('#dialogRoot .pal-row').forEach(row => {
    row.style.display = !needle || (row.dataset.title || '').includes(needle) ? '' : 'none';
  });
  $$('#dialogRoot .pal-group').forEach(group => {
    const any = $$('.pal-row', group).some(row => row.style.display !== 'none');
    group.style.display = any ? '' : 'none';
  });
}
