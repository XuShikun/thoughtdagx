/* PROTOTYPE — variant A wizard + shared import planning/execution.
   Ticket #12. Not production code. */

/* ---------------- planning ---------------- */

function buildPlans(d) {
  if (d.mode === 'external') {
    const ext = state.external[d.extSession];
    return ext ? [planExternal(ext)] : [];
  }
  const self = state.sessions[d.anchorSession];
  if (!self) return [];
  const list = d.scope === 'tree' ? [...ancestorChain(d.anchorSession), self] : [self];
  const batch = new Set(list.map(s => s.id));
  return list.map(s => planSession(s, d, batch));
}

function planSession(s, d) {
  const st = sessionState(s.id);
  const base = {
    kind: 'session', sessionId: s.id, title: s.title,
    meta: `${s.turns} 轮 · ${s.updated} · ${wsName(s.ws)}`,
    status: st.label, tone: st.tone, parentSessionId: s.parent, conflict: null,
  };
  if (st.key === 'on-canvas') {
    return { ...base, mode: 'noop', conflict: 'on-canvas', note: '已在当前画布；不会重复导入。' };
  }
  if (st.key === 'home-elsewhere') {
    const res = d.resolutions?.[s.id] || 'link';
    if (res === 'open-home') {
      return { ...base, mode: 'open-home', conflict: 'home', resolution: res,
        note: `此画布只显示只读链接；改为在归属画布「${canvasName(st.home)}」中打开。` };
    }
    if (res === 'migrate') {
      if (s.running) {
        return { ...base, mode: 'link', conflict: 'home', resolution: 'link',
          note: '会话正在运行，不能迁移归属；先保持只读链接。' };
      }
      return { ...base, mode: 'migrate', conflict: 'home', resolution: res,
        note: '迁移归属：此画布成为归属画布，原画布改为只读链接。' };
    }
    return { ...base, mode: 'link', conflict: 'home', resolution: 'link',
      note: `导入后在此画布显示为只读链接；写操作留在「${canvasName(st.home)}」。` };
  }
  if (st.key === 'diverged') {
    return { ...base, mode: 'reimport', conflict: 'diverged',
      note: `源会话已有外部追加；将作为第 ${generationOf(s) + 1} 代重新导入，旧会话保留。` };
  }
  if (st.key === 'locked') {
    return { ...base, mode: 'locked', conflict: 'locked',
      note: '源会话无法确认空闲；先导入为只读快照，之后可重新检查并接管。' };
  }
  if (st.key === 'running') {
    return { ...base, mode: 'owned', conflict: 'running',
      note: '运行中；导入后跟随实时投影，新轮次继续写入。' };
  }
  return { ...base, mode: 'owned', note: '导入后由 DSH 持有写权。' };
}

function planExternal(ext) {
  const st = externalState(ext);
  const base = {
    kind: 'external', extId: ext.id, title: ext.title,
    meta: `${wsName(ext.ws)} · ${ext.messages} 条消息 · ${ext.updated}`,
    status: st.label, tone: st.tone, conflict: null,
  };
  if (st.key === 'blocked') {
    return { ...base, mode: 'blocked', conflict: 'workspace',
      reason: 'cwd 未注册为工作区；先在 DSH 中注册这个目录，再导入。' };
  }
  if (st.key === 'imported') {
    return { ...base, mode: 'noop', conflict: 'imported', sessionId: ext.imported.sessionId,
      note: '已导入；再次导入会打开已有会话，不会新建。' };
  }
  if (st.key === 'diverged') {
    return { ...base, mode: 'reimport-external', conflict: 'diverged',
      generation: ext.imported.generation + 1,
      note: `源会话已有新增轮次；将作为第 ${ext.imported.generation + 1} 代重新导入。` };
  }
  if (st.key === 'ready') {
    return { ...base, mode: 'external', locked: false, conflict: 'takeover',
      note: '将创建新会话，并一次性带入原对话。' };
  }
  return { ...base, mode: 'external', locked: true, conflict: 'locked',
    note: '无法确认空闲：先导入为只读快照，之后可重新检查并接管。' };
}

function summaryText(plans) {
  if (!plans.length) return '尚未选择会话';
  const names = {
    owned: '可写导入', locked: '只读快照', link: '只读链接', migrate: '迁移归属',
    reimport: '重新导入', external: '接管导入', 'external-locked': '只读快照',
    'reimport-external': '重新导入', noop: '未变更', 'open-home': '打开归属画布',
    blocked: '无法导入',
  };
  const counts = {};
  for (const p of plans) {
    const key = p.mode === 'external' && p.locked ? 'external-locked' : p.mode;
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.entries(counts).map(([k, n]) => `${n} 个${names[k] || k}`).join(' · ');
}

function actionableCount(plans) {
  return plans.filter(p => ['owned', 'locked', 'link', 'migrate', 'reimport', 'external', 'reimport-external'].includes(p.mode)).length;
}

function importActionLabel(d, plans) {
  if (d.mode === 'external') {
    const acts = plans.filter(p => !['blocked', 'noop'].includes(p.mode));
    if (!acts.length) return plans.some(p => p.mode === 'noop') ? '打开已有会话' : '导入并接管';
    if (acts.every(p => p.mode === 'reimport-external')) {
      const gens = [...new Set(acts.map(p => p.generation))];
      return gens.length === 1 ? `重新导入为 g${gens[0]}` : '重新导入';
    }
    if (acts.every(p => p.mode === 'external')) {
      if (acts.every(p => p.locked)) {
        return acts.length === 1 ? '导入为只读快照' : `导入 ${acts.length} 个只读快照`;
      }
      if (acts.length === 1) return '导入并接管';
      return `导入并接管 ${acts.length} 个会话`;
    }
    return `导入 ${acts.length} 个会话`;
  }
  const acts = plans.filter(p => ['owned', 'locked', 'link', 'migrate', 'reimport'].includes(p.mode));
  if (!acts.length) return '打开已有会话';
  if (acts.every(p => p.mode === 'link')) return `放置 ${acts.length} 个只读链接`;
  if (acts.every(p => p.mode === 'migrate')) return `迁移 ${acts.length} 个归属`;
  if (acts.every(p => p.mode === 'locked')) return `导入 ${acts.length} 个快照`;
  return `导入 ${acts.length} 个会话`;
}

/* ---------------- execution ---------------- */

function executePlans(plans) {
  const batch = new Set(plans.map(p => p.sessionId).filter(Boolean));
  const items = [];
  const importedIds = [];
  let focusId = null;

  for (const p of plans) {
    if (p.mode === 'blocked') {
      items.push({ title: p.title, tone: 'fail', note: p.reason, mode: 'blocked' });
      continue;
    }
    if (p.mode === 'noop') {
      if (p.sessionId) focusId = focusId || p.sessionId;
      const onCanvas = !!p.sessionId && state.frames.some(f => f.sessionId === p.sessionId);
      items.push({ title: p.title, tone: 'ok', note: p.note, mode: 'noop', sessionId: p.sessionId, onCanvas });
      continue;
    }
    if (p.mode === 'open-home') {
      items.push({ title: p.title, tone: 'ok', note: p.note, mode: 'open-home',
        sessionId: p.sessionId, canvasId: sessionState(p.sessionId).home });
      continue;
    }
    if (p.kind === 'external') {
      const ext = state.external[p.extId];
      const old = ext.imported;
      const generation = p.mode === 'reimport-external' ? old.generation + 1 : 1;
      const id = old && generation > 1 ? `${old.sessionId}-g${generation}` : `x-${ext.id}-1`;
      if (p.mode === 'reimport-external') {
        for (const f of state.frames) if (f.sessionId === old.sessionId) f.stale = generation;
      }
      const ns = createExternalSession(ext, { locked: !!p.locked, generation, id });
      addFrameForSession(ns, ns.locked ? 'locked' : 'owned', null);
      importedIds.push(ns.id);
      focusId = focusId || ns.id;
      items.push({
        title: ext.title,
        tone: ns.locked ? 'warn' : 'ok',
        note: ns.locked
          ? `已接管为第 ${generation} 代，先以只读快照打开。`
          : `已接管为第 ${generation} 代；原 CLI 请保持关闭。`,
        mode: ns.locked ? 'locked' : 'external',
        sessionId: ns.id,
      });
      continue;
    }

    const s = state.sessions[p.sessionId];
    if (!s) continue;

    if (p.mode === 'owned' || p.mode === 'locked' || p.mode === 'migrate') {
      s.home = CURRENT_CANVAS.id;
      const kind = p.mode === 'locked' ? 'locked' : 'owned';
      const parentId = batch.has(p.parentSessionId) &&
        state.sessions[p.parentSessionId]?.home === CURRENT_CANVAS.id ? p.parentSessionId : null;
      addFrameForSession(s, kind, parentId);
      importedIds.push(s.id);
      focusId = focusId || s.id;
      items.push({
        title: s.title,
        tone: kind === 'locked' ? 'warn' : 'ok',
        note: kind === 'locked'
          ? '已导入为只读快照；可稍后重新检查并接管。'
          : '已导入；此画布为归属画布。',
        mode: p.mode,
        sessionId: s.id,
      });
      continue;
    }

    if (p.mode === 'link') {
      const home = sessionState(s.id).home;
      const frame = addFrameForSession(s, 'link', null);
      frame.homeCanvas = home;
      focusId = focusId || s.id;
      items.push({ title: s.title, tone: 'ok', mode: 'link', sessionId: s.id,
        note: `已作为只读链接放在画布上；归属「${canvasName(home)}」。` });
      continue;
    }

    if (p.mode === 'reimport') {
      const ns = reimportSession(p.sessionId);
      importedIds.push(ns.id);
      focusId = focusId || ns.id;
      items.push({ title: ns.title, tone: 'ok', mode: 'reimport', sessionId: ns.id,
        note: `已重新导入为第 ${generationOf(ns)} 代；旧代际保留。` });
    }
  }

  return { items, importedIds, focusId };
}

function createExternalSession(ext, { locked, generation, id }) {
  const session = {
    id, ws: ext.ws || 'research', title: ext.title, turns: ext.messages, updated: '刚刚',
    origin: 'imported', home: CURRENT_CANVAS.id, parent: null,
    locked: locked ? { reason: 'unconfirmed' } : null,
    diverged: null, running: false,
    source: { provider: '外部 CLI', providerSessionId: `${ext.id}-src`, generation },
    sample: ext.ws === 'audit' ? 'audit' : 'research',
  };
  state.sessions[id] = session;
  if (!state.wsSessions[session.ws]) state.wsSessions[session.ws] = [];
  state.wsSessions[session.ws].unshift(id);
  ext.imported = { sessionId: id, generation };
  ext.diverged = false;
  return session;
}

function reimportSession(sessionId) {
  const s = state.sessions[sessionId];
  if (!s) return null;
  const generation = generationOf(s) + 1;
  const id = `${sessionId}-g${generation}`;
  const next = {
    ...structuredClone(s), id, home: CURRENT_CANVAS.id, locked: null, diverged: null,
    updated: '刚刚', source: { ...(s.source || { provider: '外部 CLI', providerSessionId: 'unknown' }), generation },
  };
  state.sessions[id] = next;
  if (!state.wsSessions[next.ws]) state.wsSessions[next.ws] = [];
  state.wsSessions[next.ws].unshift(id);
  for (const f of state.frames) if (f.sessionId === sessionId) f.stale = generation;
  const ext = externalList().find(e => e.imported?.sessionId === sessionId);
  if (ext) { ext.imported = { sessionId: id, generation }; ext.diverged = false; }
  addFrameForSession(next, 'owned', null);
  return next;
}

/* ---------------- shared bits ---------------- */

function statusChip(st) {
  const cls = st.tone === 'ok' ? 'green' : st.tone === 'warn' ? 'warn' : st.tone === 'fail' ? 'danger' : '';
  return `<span class="chip ${cls}">${esc(st.label)}</span>`;
}

function externalGroups() {
  const groups = [];
  for (const ext of externalList()) {
    const key = ext.ws || '';
    let group = groups.find(g => g.id === key);
    if (!group) {
      group = {
        id: key,
        label: key ? `${wsName(key)} · ${wsPath(key)}` : '未注册工作区',
        items: [],
      };
      groups.push(group);
    }
    group.items.push(ext);
  }
  return groups;
}

function externalChoiceHtml(ext, selected, action = 'choose-external') {
  const st = externalState(ext);
  return `<div class="choice ${selected ? 'on' : ''}" data-action="${action}" data-ext="${ext.id}">
    <span class="radio"></span>
    <span class="choice-main">
      <span class="choice-title">${esc(ext.title)}</span>
      <span class="choice-desc">${ext.messages} 条消息 · ${esc(ext.updated)} · ${externalIdle(ext)}</span>
    </span>
    ${statusChip(st)}
  </div>`;
}

function scanningHtml() {
  return `<div class="scanning">正在扫描本机外部 CLI 会话…<div class="bar"></div></div>`;
}

function startScan(d) {
  d.scanning = true;
  setTimeout(() => {
    if (state.dialog !== d) return;
    d.scanning = false;
    render();
  }, 700);
}

function takeoverCallout(ext, ack) {
  const uncertain = ext.idle !== 'confirmed';
  return `<div class="callout ${uncertain ? '' : 'info'}">
    ${icon('warn')}
    <div>
      <strong>导入会接管原 CLI 会话，不是同步</strong>
      会创建新的侧边栏会话，把原对话一次性带入，并接管后续写入。原 CLI 请勿同时打开。
      ${uncertain ? '当前无法确认原会话空闲，导入后会先落地为只读快照。' : ''}
      <label class="ack"><input type="checkbox" data-change="ack" ${ack ? 'checked' : ''} />
        我了解：需要关闭原 CLI 会话，后续写入只发生在新会话中</label>
    </div>
  </div>`;
}

/* ---------------- variant A dialog ---------------- */

function openWizard(sessionId) {
  const chain = ancestorChain(sessionId);
  state.menu = null;
  state.dialog = {
    kind: 'wizard', mode: 'sessions', anchorSession: sessionId,
    scope: 'single', resolutions: {}, step: 0, ack: true,
    result: null, importedIds: [], focusId: null,
    hasTree: chain.length > 0,
  };
  render();
}

function openWizardExternal(preselect) {
  state.menu = null;
  state.dialog = {
    kind: 'wizard', mode: 'external', extSession: preselect || null,
    resolutions: {}, step: 0, ack: false, scanning: true,
    result: null, importedIds: [], focusId: null,
  };
  render();
  startScan(state.dialog);
}

function renderWizard(d) {
  const isExternal = d.mode === 'external';
  const ext = isExternal && d.extSession ? state.external[d.extSession] : null;
  const self = !isExternal ? state.sessions[d.anchorSession] : null;
  const title = isExternal ? '导入外部会话到画布' : '导入到画布';
  const sub = isExternal
    ? (ext ? `${ext.title} · ${wsName(ext.ws)}` : '从本机扫描到的外部会话中选择一个')
    : (self ? `「${self.title}」· ${wsName(self.ws)} / ${wsPath(self.ws)}` : '');

  const labels = isExternal ? ['选择会话', '接管预检', '完成'] : ['目标与范围', '预检', '完成'];

  return `<div class="modal-backdrop">
    <div class="modal wizard" role="dialog" aria-modal="true">
      <div class="modal-head">
        <span class="head-icon">${icon(isExternal ? 'ext' : 'import')}</span>
        <div class="modal-head-text">
          <h2 class="modal-title">${title}</h2>
          <p class="modal-sub">${esc(sub)}</p>
        </div>
        <button class="icon-btn" data-action="dialog-close" title="关闭">${icon('close')}</button>
      </div>
      <div class="stepper">
        ${labels.map((label, i) => `
          <div class="step ${d.step === i ? 'on' : d.step > i ? 'done' : ''}">
            <span class="n">${d.step > i ? '✓' : i + 1}</span><span>${label}</span>
          </div>
          ${i < labels.length - 1 ? '<span class="step-line"></span>' : ''}`).join('')}
      </div>
      <div class="modal-body">${d.step === 0 ? wizardStepZero(d) : d.step === 1 ? wizardPreflight(d) : wizardResult(d)}</div>
      <div class="modal-foot">${wizardFoot(d)}</div>
    </div>
  </div>`;
}

function wizardStepZero(d) {
  if (d.mode === 'external') return wizardExternalPick(d);
  const self = state.sessions[d.anchorSession];
  const chain = ancestorChain(d.anchorSession);
  const hasTree = chain.length > 0;
  return `
    <div class="field">
      <span class="field-label">归属画布</span>
      <div class="tree-row self" style="border:1px solid var(--border);border-radius:8px;padding:8px 10px">
        ${icon('canvas')}<span class="tree-title">${CURRENT_CANVAS.name}</span>
        <span class="chip accent">当前画布</span>
      </div>
      <div class="field-hint">导入后此画布成为归属画布；其他画布只显示只读链接。</div>
    </div>
    <div class="field">
      <span class="field-label">导入范围</span>
      <div class="choice-list">
        <div class="choice ${d.scope === 'single' ? 'on' : ''}" data-action="set-scope" data-scope="single">
          <span class="radio"></span>
          <span class="choice-main">
            <span class="choice-title">仅此会话</span>
            <span class="choice-desc">只把「${esc(self.title)}」的 ${self.turns} 轮放到画布。</span>
          </span>
        </div>
        <div class="choice ${d.scope === 'tree' ? 'on' : ''} ${hasTree ? '' : 'disabled'}"
          data-action="${hasTree ? 'set-scope' : 'noop'}" data-scope="tree">
          <span class="radio"></span>
          <span class="choice-main">
            <span class="choice-title">此会话及上游血缘</span>
            <span class="choice-desc">${hasTree
              ? `先导入 ${chain.length} 个上游会话，再导入「${esc(self.title)}」；画布上保留血缘边。`
              : '没有记录的上游血缘；外部会话不自动生成血缘边。'}</span>
          </span>
          ${hasTree ? '<span class="chip">含 ' + chain.length + ' 个上游</span>' : ''}
        </div>
      </div>
      <div class="tree-preview">
        ${(d.scope === 'tree' ? chain : []).map(s => treePreviewRow(s)).join('')}
        ${treePreviewRow(self, true)}
      </div>
    </div>`;
}

function treePreviewRow(s, self = false) {
  return `<div class="tree-row ${self ? 'self' : ''}">
    <span class="elbow"></span>
    <span class="tree-title">${esc(s.title)}</span>
    <span class="tree-meta">${s.turns} 轮</span>
    ${statusChip(sessionState(s.id))}
  </div>`;
}

function wizardExternalPick(d) {
  if (d.scanning) return scanningHtml();
  const groups = externalGroups();
  return `
    <div class="field" style="margin-top:4px">
      <span class="field-label">扫描到的外部会话</span>
      <div class="choice-list">
        ${groups.map(group => `
          <div class="palette-group-label">${esc(group.label)}</div>
          ${group.items.map(ext => externalChoiceHtml(ext, d.extSession === ext.id)).join('')}
        `).join('')}
      </div>
    </div>
    ${d.extSession ? takeoverCallout(state.external[d.extSession], d.ack) : ''}`;
}

function wizardPreflight(d) {
  const plans = buildPlans(d);
  if (!plans.length) {
    return '<div class="sheet-empty">尚未选择要导入的会话。</div>';
  }
  return `
    <div class="preflight">
      ${plans.map(p => preflightRow(p, d)).join('')}
    </div>
    <div class="summary-rule"></div>
    <div class="summary-line">${summaryText(plans)}</div>`;
}

function preflightRow(p, d) {
  const iconName = p.kind === 'external' ? 'ext' : 'canvas';
  let action = '';
  if (p.conflict === 'home') {
    action = `<div class="pf-action">
      <select class="select" data-change="resolution" data-session="${p.sessionId}">
        <option value="link" ${p.resolution === 'link' ? 'selected' : ''}>只读链接</option>
        <option value="open-home" ${p.resolution === 'open-home' ? 'selected' : ''}>打开归属画布</option>
        <option value="migrate" ${p.resolution === 'migrate' ? 'selected' : ''}
          ${state.sessions[p.sessionId]?.running ? 'disabled' : ''}>迁移归属</option>
      </select></div>`;
  }
  return `<div class="pf-row ${p.mode === 'blocked' ? 'blocked' : ''}">
    <span class="pf-icon">${icon(iconName)}</span>
    <div class="pf-main">
      <div class="pf-title">${esc(p.title)} ${statusChip({ label: p.status, tone: p.tone })}</div>
      <div class="pf-meta">${esc(p.meta)}</div>
      <div class="pf-reason ${p.mode === 'blocked' ? 'danger' : ''}">${esc(p.note || p.reason || '')}</div>
    </div>
    ${action}
  </div>`;
}

function wizardResult(d) {
  if (!d.result) return '';
  return `<div class="result-list">${d.result.map(resultRowHtml).join('')}</div>`;
}

function resultRowHtml(r) {
  const iconName = r.tone === 'ok' ? 'check' : r.tone === 'warn' ? 'warn' : 'close';
  const actions = [];
  if (r.mode === 'locked' && r.sessionId) {
    actions.push(`<button class="btn small" data-action="recheck" data-session="${r.sessionId}">重新检查并接管</button>`);
  }
  if (r.mode === 'noop' && r.sessionId) {
    actions.push(r.onCanvas
      ? `<button class="btn ghost small" data-action="focus-frame" data-session="${r.sessionId}">在画布中定位</button>`
      : `<button class="btn ghost small" data-action="open-sidebar" data-session="${r.sessionId}">在侧边栏打开</button>`);
  }
  if (r.mode === 'open-home' && r.canvasId) {
    actions.push(`<button class="btn ghost small" data-action="open-home" data-canvas="${r.canvasId}">打开归属画布</button>`);
  }
  if (['reimport', 'external', 'reimport-external'].includes(r.mode) && r.sessionId) {
    actions.push(`<button class="btn ghost small" data-action="open-sidebar" data-session="${r.sessionId}">在侧边栏打开</button>`);
  }
  return `<div class="result-row ${r.tone}">
    <span class="result-icon">${icon(iconName)}</span>
    <div class="result-main">
      <div class="result-title">${esc(r.title)}</div>
      <div class="result-note">${esc(r.note)}</div>
      ${actions.length ? `<div class="result-actions">${actions.join('')}</div>` : ''}
    </div>
  </div>`;
}

function resultCanFocus(d) {
  if (!d) return false;
  if (d.importedIds && d.importedIds.length) return true;
  return !!d.focusId && state.frames.some(f => f.sessionId === d.focusId);
}

function wizardFoot(d) {
  if (d.step === 2) {
    const canFocus = resultCanFocus(d);
    return `<button class="btn ${canFocus ? 'ghost' : 'primary'}" data-action="dialog-close">完成</button>
      <span class="spacer"></span>
      ${d.focusId ? `<button class="btn ghost" data-action="open-sidebar" data-session="${d.focusId}">在侧边栏打开</button>` : ''}
      ${canFocus ? '<button class="btn primary" data-action="open-canvas-result">在画布中打开</button>' : ''}`;
  }
  if (d.step === 0) {
    const ready = d.mode !== 'external' || (d.extSession && d.ack);
    return `<span class="spacer"></span>
      <button class="btn ghost" data-action="dialog-close">取消</button>
      <button class="btn primary" data-action="wizard-next" ${ready ? '' : 'disabled'}>
        ${d.mode === 'external' ? '预检接管' : '预检'}</button>`;
  }
  const plans = buildPlans(d);
  const ready = plans.length > 0 && plans.some(p => p.mode !== 'blocked') &&
    (d.mode !== 'external' || d.ack);
  return `<button class="btn ghost" data-action="wizard-back">上一步</button>
    <span class="spacer"></span>
    <span class="summary">${summaryText(plans)}</span>
    <button class="btn primary" data-action="wizard-import" ${ready ? '' : 'disabled'}>${importActionLabel(d, plans)}</button>`;
}

/* ---------------- variant A actions ---------------- */

function setWizardScope(scope) {
  const d = state.dialog;
  if (!d || d.kind !== 'wizard') return;
  if (scope === 'tree' && !d.hasTree) return;
  d.scope = scope;
  render();
}

function chooseExternal(extId) {
  const d = state.dialog;
  if (!d || d.kind !== 'wizard') return;
  d.extSession = extId;
  d.ack = false;
  render();
}

function setAck(checked) {
  const d = state.dialog;
  if (!d) return;
  d.ack = checked;
  render();
}

function setResolution(sessionId, value) {
  const d = state.dialog;
  if (!d) return;
  d.resolutions[sessionId] = value;
  render();
}

function wizardNext() {
  const d = state.dialog;
  if (!d || d.kind !== 'wizard') return;
  if (d.mode === 'external' && (!d.extSession || !d.ack)) return;
  d.step = 1;
  render();
}

function wizardBack() {
  const d = state.dialog;
  if (!d || d.kind !== 'wizard') return;
  d.step = 0;
  render();
}

function wizardImport() {
  const d = state.dialog;
  if (!d || d.kind !== 'wizard') return;
  const plans = buildPlans(d);
  if (!plans.length) return;
  if (d.mode === 'external' && !d.ack) return;
  const { items, importedIds, focusId } = executePlans(plans);
  d.step = 2;
  d.result = items;
  d.importedIds = importedIds;
  d.focusId = focusId;
  render();
  announceImport(focusId, importedIds);
}

function announceImport(focusId, importedIds) {
  const focus = focusId ? state.sessions[focusId] : null;
  if (!importedIds.length) {
    showToast(focus ? `已打开已有会话：「${focus.title}」` : '没有需要导入的会话');
  } else {
    showToast(focus ? `导入完成：「${focus.title}」` : '导入完成');
  }
}
