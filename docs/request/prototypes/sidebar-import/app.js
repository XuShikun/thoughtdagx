/* PROTOTYPE — wiring. Ticket #12. Not production code.
   Entry point; loads after data.js, canvas-ui.js, wizard.js, palette-sheet.js. */

function render() {
  renderSidebar();
  renderCanvasTop();
  renderFrames();
  renderProtobar();
  renderMenu();
  renderDialog();
  renderDropHint();
}

function renderDialog() {
  const root = $('#dialogRoot');
  const d = state.dialog;
  if (!d) { root.innerHTML = ''; return; }
  if (d.kind === 'wizard') root.innerHTML = renderWizard(d);
  else if (d.kind === 'palette') root.innerHTML = renderPalette(d);
  else if (d.kind === 'sheet') root.innerHTML = renderSheet(d);
}

function closeDialog() {
  state.dialog = null;
  render();
}

/* ---------------- variants / scenarios ---------------- */

function setVariant(step) {
  const index = VARIANTS.findIndex(v => v.id === state.variant);
  const next = VARIANTS[(index + step + VARIANTS.length) % VARIANTS.length];
  state.variant = next.id;
  state.dialog = null;
  state.menu = null;
  state.selectMode = false;
  state.selected.clear();
  syncUrl();
  render();
}

function setScenario(id) {
  resetWork(state.variant, id);
  syncUrl();
  render();
}

function syncUrl() {
  const url = new URL(location.href);
  url.searchParams.set('variant', state.variant);
  url.searchParams.set('scenario', state.scenario);
  history.replaceState(null, '', url);
}

/* ---------------- actions ---------------- */

function handleAction(action, el, event) {
  const id = el.dataset.session;
  switch (action) {
    case 'variant-prev': return setVariant(-1);
    case 'variant-next': return setVariant(1);
    case 'scenario': return setScenario(el.dataset.scenario);

    case 'new-session':
      return showToast('原型：新建会话与 provider 选择在另一张票中，这里只演示导入入口。');
    case 'new-session-ws':
      return showToast(`原型：在「${wsName(el.dataset.ws)}」中新建会话。`);
    case 'new-ws':
      return showToast('原型：新建工作区。');
    case 'ws-settings':
      return showToast(`原型：工作区「${wsName(el.dataset.ws)}」设置。`);
    case 'foot-menu':
      return showToast('原型：设置菜单。');
    case 'copy-id':
      closeMenu();
      return showToast(`会话 ID：${id}（原型未写入剪贴板）`);
    case 'explain-workspace':
      return showToast('在 DSH 侧边栏添加工作区并选择该 cwd，注册后即可导入。');

    case 'section-menu':
      return openSectionMenu(event.clientX, event.clientY);
    case 'session-menu':
      return openSessionMenu(id, event.clientX, event.clientY);
    case 'ws-menu':
      return openWsMenu(el.dataset.ws, event.clientX, event.clientY);

    case 'import-session':
      return openWizard(id);
    case 'palette-with':
      return openPalette({ sessionId: id });
    case 'import-external':
      return openWizardExternal();
    case 'open-palette':
      return openPalette();

    case 'toggle-select-mode':
      return toggleSelectMode();
    case 'toggle-select':
      return toggleSelect(id);
    case 'select-all':
      return selectAllSessions();
    case 'open-sheet':
      return openSheet();

    case 'dialog-close':
      return closeDialog();
    case 'wizard-next':
      return wizardNext();
    case 'wizard-back':
      return wizardBack();
    case 'wizard-import':
      return wizardImport();
    case 'set-scope':
      return setWizardScope(el.dataset.scope);
    case 'choose-external':
      return chooseExternal(el.dataset.ext);

    case 'palette-tab':
      return setPaletteMode(el.dataset.mode);
    case 'palette-row':
      return togglePaletteSession(id);
    case 'palette-ext':
      return togglePaletteExternal(el.dataset.ext);
    case 'palette-import':
      return runPaletteImport();

    case 'sheet-tab':
      return setSheetMode(el.dataset.mode);
    case 'sheet-toggle-session':
      return toggleSheetSession(id);
    case 'sheet-toggle-ext':
      return toggleSheetExternal(el.dataset.ext);
    case 'sheet-resolution':
      return setSheetResolution(id, el.dataset.value);
    case 'sheet-import':
      return runSheetImport();

    case 'recheck':
      return recheckSession(id);
    case 'ignore-divergence':
      return ignoreDivergence(id);
    case 'reimport':
      return reimportFromFrame(id);
    case 'open-home':
      return openHomeCanvas(el.dataset.canvas);
    case 'open-sidebar':
      return openSidebarView(id);
    case 'focus-frame':
      closeMenu();
      return focusFrameOf(id);
    case 'focus-newer':
      return focusFrameOf(id);

    case 'open-canvas-result': {
      const d = state.dialog;
      const ids = d?.importedIds?.length ? d.importedIds : (d?.focusId ? [d.focusId] : []);
      state.dialog = null;
      if (ids.length) focusFrames(ids);
      else { render(); showToast('已回到画布。'); }
      return;
    }
    case 'noop':
      return;
    default:
      return;
  }
}

document.addEventListener('click', event => {
  const actionEl = event.target.closest('[data-action]');
  if (actionEl) {
    event.preventDefault();
    handleAction(actionEl.dataset.action, actionEl, event);
    return;
  }

  if (event.target.classList.contains('modal-backdrop') ||
      event.target.classList.contains('palette-backdrop')) {
    closeDialog();
    return;
  }

  if (state.menu) {
    closeMenu();
    return;
  }

  const row = event.target.closest('.session-row');
  if (row) {
    const id = row.dataset.session;
    if (state.variant === 'C' && state.selectMode) toggleSelect(id);
    else openSidebarView(id);
  }
});

document.addEventListener('change', event => {
  const el = event.target;
  if (el.dataset.change === 'resolution') setResolution(el.dataset.session, el.value);
  else if (el.dataset.change === 'ack') setAck(el.checked);
  else if (el.dataset.change === 'include-ancestors') setIncludeAncestors(el.checked);
});

document.addEventListener('input', event => {
  const el = event.target;
  if (el.dataset.input === 'sidebar-search') {
    state.query = el.value;
    applySidebarFilter(el.value);
  } else if (el.dataset.input === 'palette-search' && state.dialog) {
    state.dialog.search = el.value;
    applyPaletteFilter(el.value);
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (state.dialog) closeDialog();
    else if (state.menu) closeMenu();
    else if (state.selectMode) toggleSelectMode();
    return;
  }
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName);
  if (!typing && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    setVariant(event.key === 'ArrowLeft' ? -1 : 1);
  }
});

/* ---------------- drag (variant B) ---------------- */

function bindDrag() {
  const viewport = $('#canvasViewport');

  document.addEventListener('dragstart', event => {
    const row = event.target.closest('.session-row');
    if (!row || !['A', 'B'].includes(state.variant)) return;
    state.dragSession = row.dataset.dragSession;
    event.dataTransfer.setData('application/x-dsh-session', state.dragSession);
    event.dataTransfer.setData('text/plain', state.dragSession);
    event.dataTransfer.effectAllowed = 'copy';
  });

  document.addEventListener('dragend', () => {
    state.dragSession = null;
    state.dropHint = false;
    viewport.classList.remove('drag-active');
    renderDropHint();
  });

  viewport.addEventListener('dragover', event => {
    if (!state.dragSession) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!state.dropHint) {
      state.dropHint = true;
      viewport.classList.add('drag-active');
      renderDropHint();
    }
  });

  viewport.addEventListener('dragleave', event => {
    if (viewport.contains(event.relatedTarget)) return;
    state.dropHint = false;
    viewport.classList.remove('drag-active');
    renderDropHint();
  });

  viewport.addEventListener('drop', event => {
    if (!state.dragSession) return;
    event.preventDefault();
    const id = event.dataTransfer.getData('application/x-dsh-session') || state.dragSession;
    state.dragSession = null;
    state.dropHint = false;
    viewport.classList.remove('drag-active');
    renderDropHint();
    if (state.variant === 'B') {
      openPalette({ sessionId: id, dropPos: { x: event.clientX, y: event.clientY } });
    } else {
      openWizard(id);
    }
  });
}

function reimportFromFrame(id) {
  const next = reimportSession(id);
  if (!next) return;
  focusFrames([next.id]);
  showToast(`已重新导入为第 ${generationOf(next)} 代`);
}

/* ---------------- init ---------------- */

function init() {
  const params = new URLSearchParams(location.search);
  const variant = VARIANTS.some(v => v.id === params.get('variant')) ? params.get('variant') : 'A';
  const scenario = SCENARIOS.some(s => s.id === params.get('scenario')) ? params.get('scenario') : 'normal';
  resetWork(variant, scenario);
  bindDrag();
  render();
}

init();
