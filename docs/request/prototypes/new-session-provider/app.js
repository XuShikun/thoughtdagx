/* PROTOTYPE — new session & provider selection.
   Throwaway: no persistence, no real host. All data is in-memory and resets on
   reload. Variants:
     A  canvas toolbar + centered dialog
     B  inline draft session frame on the canvas
     C  hand off to DSH's native new-session page
   The sidebar's native New Session never auto-places on the canvas; the user
   imports a session explicitly. */

(() => {
  'use strict';

  /* ------------------------------------------------------------------ data */

  const WORKSPACES = [
    { id: 'w1', label: 'agent-memory', path: '~/research/agent-memory', available: true },
    { id: 'w2', label: 'audit-2026', path: '~/work/audit-2026', available: true },
    { id: 'w3', label: 'scratch', path: '~/notes/scratch', available: true },
    { id: 'bad', label: 'legacy', path: '~/missing/legacy', available: false },
  ];

  const PROVIDERS = [
    { id: 'claude', name: 'Claude Agent SDK', icon: '◆', sub: '已认证 · 工具 / 文件回退 / 分支', available: true },
    { id: 'dsh', name: '原生 DSH', icon: '◇', sub: '本期仅预留接口', available: false },
    { id: 'cli', name: '其他 CLI', icon: '▢', sub: '未接入', available: false },
  ];

  const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
  const PERMS = [
    ['default', '默认 · 每次询问风险操作'],
    ['plan', '计划模式 · 先给方案'],
    ['accept-edits', '自动接受文件编辑'],
  ];

  const VARIANTS = {
    A: { name: '工具栏 + 对话框', note: '对话框填写创建参数' },
    B: { name: '画布内联草稿分区', note: '在画布上直接成形' },
    C: { name: '跳 DSH 原生新会话页', note: '复用原生 preset / 目录选择' },
  };

  const INITIAL_FRAMES = [
    {
      id: 's1', title: '文献综述 · 检索策略', provider: 'claude', cwd: 'w1',
      x: 40, y: 80, w: 460, tone: 's1', status: 'idle', locked: true, draft: false, from: null,
      turns: [
        { q: '检索策略的分歧点在哪里？', a: '三组实验的分歧集中在召回与精排的权重分配，先按数据来源拆开看。', tools: 3 },
        { q: '把消融实验的失败原因归一下类', a: '主要分三类：数据泄漏、检索深度不足、评估口径不一致。', tools: 5 },
        { q: '下一步该补哪组对照？', a: '建议补一组去掉重排的对照，保持检索深度不变，再比召回。', tools: 2 },
      ],
    },
    {
      id: 's2', title: '审计数据清洗', provider: 'claude', cwd: 'w2',
      x: 560, y: 80, w: 400, tone: 's2', status: 'running', locked: true, draft: false, from: null,
      turns: [
        { q: '先把异常值规则列出来', a: '按金额、时间、重复键三类整理，先给出可复核的阈值。', tools: 4 },
        { q: '跑一遍规则，输出命中列表', a: '正在运行 3 个清洗脚本，命中行会写回本轮的产物。', tools: 2 },
      ],
    },
    {
      id: 's3', title: '分支：替代检索策略', provider: 'claude', cwd: 'w1',
      x: 560, y: 400, w: 400, tone: 's3', status: 'idle', locked: true, draft: false,
      from: { frame: 's1', turn: 1 },
      turns: [
        { q: '如果去掉重排，召回会掉多少？', a: '先用同一批查询跑无重排基线，召回变化按来源分组看。', tools: 1 },
        { q: '补一组对照实验', a: '待发送：新增 200 条查询，控制检索深度。', tools: 0, pending: true },
      ],
    },
  ];

  const INITIAL_SESSIONS = [
    { id: 's1', workspace: 'w1', title: '文献综述 · 检索策略', meta: '3 轮 · 2 小时前', onCanvas: true },
    { id: 's2', workspace: 'w2', title: '审计数据清洗', meta: '运行中 · 2 轮', onCanvas: true, running: true },
    { id: 's3', workspace: 'w1', title: '分支：替代检索策略', meta: '2 轮 · 从 #2 分支', onCanvas: true },
    { id: 's5', workspace: 'w1', title: '旧版清洗脚本', meta: '外部导入 · 只读', onCanvas: false },
    { id: 's6', workspace: 'w3', title: '临时摘要', meta: '6 轮 · 昨天', onCanvas: false },
  ];

  /* ----------------------------------------------------------------- state */

  let seq = 0;
  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  function freshForm() {
    return {
      title: '', provider: 'claude', cwd: 'w1', model: MODELS[0], perm: 'default',
      advanced: false, invalid: false, failure: false, busy: false,
    };
  }
  function freshHero() {
    return { active: false, provider: 'claude', cwd: 'w1', text: '', error: null, busy: false };
  }

  const state = {
    variant: 'A',
    frames: [],
    sessions: [],
    modal: null,            // 'create' | 'fork' | null
    form: freshForm(),
    fork: { frameId: null, turn: 0, title: '', failure: false },
    draft: null,            // frame id of the inline draft (variant B)
    hero: freshHero(),
    menu: null,             // { kind, frameId?, turn? }
    sideMenu: null,         // sidebar session id
    composer: {},           // per-frame first-question input
    toast: null,
    newFrameId: null,
    failNext: false,
    scenario: 'reset',
  };

  let toastTimer = 0;

  /* --------------------------------------------------------------- helpers */

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function workspace(id) { return WORKSPACES.find(w => w.id === id); }
  function provider(id) { return PROVIDERS.find(p => p.id === id); }
  function cwdAvailable(id) { return !!workspace(id) && workspace(id).available; }
  function cwdPath(id) { return workspace(id) ? workspace(id).path : '—'; }
  function providerName(id) { return provider(id) ? provider(id).name : id; }
  function frameById(id) { return state.frames.find(f => f.id === id); }
  function frameHeight(f) {
    if (f.turns.length === 0) return 280;
    return Math.max(280, 66 + f.turns.length * 106);
  }
  function nodeRect(f, i) {
    return { x: f.x + 16, y: f.y + 66 + i * 106, w: f.w - 32, h: 92 };
  }
  function short(s, n = 18) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  }
  function titleFromText(text) {
    const first = String(text).trim().split(/[。！？\n]/)[0];
    return short(first || '新会话', 14);
  }
  function nextSlot() {
    const slots = [
      { x: 40, y: 500, w: 460 },
      { x: 560, y: 700, w: 400 },
      { x: 40, y: 840, w: 460 },
      { x: 560, y: 1040, w: 400 },
    ];
    for (const s of slots) {
      if (!state.frames.some(f => Math.abs(f.x - s.x) < 12 && Math.abs(f.y - s.y) < 12)) return s;
    }
    return { x: 40 + state.frames.length * 24, y: 1040, w: 460 };
  }

  function emptyFrame(opts) {
    return {
      id: opts.id || `n${++seq}`,
      title: opts.title || '未命名会话',
      provider: opts.provider || 'claude',
      cwd: opts.cwd || 'w1',
      model: opts.model || MODELS[0],
      perm: opts.perm || 'default',
      x: opts.x, y: opts.y, w: opts.w,
      tone: opts.tone || 's4',
      status: 'idle',
      locked: !!opts.locked,
      draft: !!opts.draft,
      inherited: !!opts.inherited,
      from: opts.from || null,
      turns: opts.turns || [],
    };
  }

  function showToast(msg, sub) {
    window.clearTimeout(toastTimer);
    state.toast = { msg, sub: sub || '' };
    toastTimer = window.setTimeout(() => { state.toast = null; render(); }, 5200);
  }

  function sessionFor(frameId) { return state.sessions.find(s => s.id === frameId); }

  function addSessionFor(f, opts = {}) {
    state.sessions.push({
      id: f.id,
      workspace: f.cwd,
      title: opts.title || f.title,
      meta: opts.meta || '空白 · 尚未开始',
      onCanvas: opts.onCanvas !== false,
      blank: !!opts.blank,
    });
  }

  /* ------------------------------------------------------------------ url */

  function readUrl() {
    const p = new URLSearchParams(location.search);
    const v = (p.get('variant') || 'A').toUpperCase();
    state.variant = VARIANTS[v] ? v : 'A';
    const sc = p.get('scenario') || '';
    resetBase();
    if (sc) setScenario(sc); else render();
  }

  function writeUrl() {
    const p = new URLSearchParams(location.search);
    p.set('variant', state.variant);
    if (state.scenario && state.scenario !== 'reset') p.set('scenario', state.scenario);
    else p.delete('scenario');
    history.replaceState(null, '', `${location.pathname}?${p.toString()}`);
  }

  /* -------------------------------------------------------------- scenario */

  function resetBase() {
    state.frames = clone(INITIAL_FRAMES);
    state.sessions = clone(INITIAL_SESSIONS);
    state.modal = null;
    state.form = freshForm();
    state.fork = { frameId: null, turn: 0, title: '', failure: false };
    state.draft = null;
    state.hero = freshHero();
    state.menu = null;
    state.sideMenu = null;
    state.composer = {};
    state.toast = null;
    state.newFrameId = null;
    state.failNext = false;
  }

  function openCreationSurface() {
    if (state.variant === 'A') state.modal = 'create';
    else if (state.variant === 'B') createDraft();
    else openHero();
  }

  function setScenario(name) {
    resetBase();
    state.scenario = name || 'reset';
    const v = state.variant;
    const s1 = frameById('s1');

    if (name === 'reset' || !name) { /* idle canvas */ }
    else if (name === 'create') openCreationSurface();
    else if (name === 'empty') {
      openCreationSurface();
      if (v === 'A') commitForm(false);
      else if (v === 'B') { /* draft already empty */ }
      else { state.hero.text = '把文献综述的检索策略列成一张表。'; render(); }
    } else if (name === 'locked') {
      openCreationSurface();
      if (v === 'A') commitForm(true);
      else if (v === 'B') { const id = state.draft; if (id) sendFirst(id, true); }
      else {
        state.hero.text = '先跑一遍基线，看看去掉重排后的召回变化。';
        commitNative(true);
      }
    } else if (name === 'fork') {
      state.modal = 'fork';
      state.fork = {
        frameId: 's1', turn: 1, title: `分支：${short(s1.turns[1].q, 12)}`, failure: false,
      };
    } else if (name === 'invalid') {
      openCreationSurface();
      if (v === 'A') { state.form.cwd = 'bad'; state.form.invalid = true; }
      else if (v === 'B') { const f = frameById(state.draft); if (f) f.cwd = 'bad'; }
      else { state.hero.cwd = 'bad'; state.hero.error = '工作目录不可用：请选择一个已注册的工作区。'; }
    } else if (name === 'failure') {
      openCreationSurface();
      if (v === 'A') state.form.failure = true;
      else if (v === 'B') showToast('首轮发送失败（模拟）', '运行器当前不可用；草稿与已填内容保留，可以重试。');
      else state.hero.error = '运行器当前不可用（模拟）：会话未创建，可以重试。';
    } else if (name === 'dup') {
      openCreationSurface();
      if (v === 'A') state.form.title = '文献综述 · 检索策略';
      else if (v === 'B') { const f = frameById(state.draft); if (f) f.title = '文献综述 · 检索策略'; }
      else state.hero.text = '文献综述 · 检索策略';
    }
    render();
  }

  /* --------------------------------------------------------------- actions */

  function openCreateModal() {
    state.form = freshForm();
    state.modal = 'create';
    state.menu = null;
    render();
  }

  function createDraft() {
    if (state.draft && frameById(state.draft)) {
      showToast('画布上已有一个草稿会话', '先完成或关闭它，再新建下一个。');
      render();
      return;
    }
    const slot = nextSlot();
    const f = emptyFrame({
      title: '未命名会话', provider: 'claude', cwd: 'w1',
      x: slot.x, y: slot.y, w: slot.w, draft: true,
    });
    state.frames.push(f);
    state.draft = f.id;
    state.newFrameId = f.id;
    addSessionFor(f, { title: '新会话（草稿）', meta: '草稿 · 首轮前可改', blank: true });
    render();
  }

  function openHero() {
    // DSH's hero page creates nothing until the first turn; leaving it leaves no
    // session behind. That is the native behaviour this variant reuses.
    state.hero = { ...freshHero(), active: true, text: '' };
    state.menu = null;
    render();
  }

  function commitForm(lock) {
    const f = state.form;
    if (!cwdAvailable(f.cwd)) { f.invalid = true; render(); return; }
    if (!lock && state.failNext) { state.failNext = false; f.failure = true; render(); return; }
    const slot = nextSlot();
    const frame = emptyFrame({
      title: f.title.trim() || '未命名会话',
      provider: f.provider, cwd: f.cwd, model: f.model, perm: f.perm,
      x: slot.x, y: slot.y, w: slot.w, lock: false,
    });
    state.frames.push(frame);
    state.modal = null;
    state.newFrameId = frame.id;
    addSessionFor(frame, { title: frame.title, meta: '空白 · 尚未开始', blank: true });
    if (lock) {
      sendFirst(frame.id, true);
      return;
    }
    showToast('会话已创建，尚未开始', '首轮开始前仍可修改运行器与工作目录；首轮后锁定。');
    state.form = freshForm();
    render();
  }

  function commitNative(lock) {
    const h = state.hero;
    if (!cwdAvailable(h.cwd)) {
      h.error = '工作目录不可用：请选择一个已注册的工作区。';
      render();
      return;
    }
    if (!h.text.trim()) {
      h.error = '先写下第一个问题。';
      render();
      return;
    }
    const slot = nextSlot();
    const frame = emptyFrame({
      title: titleFromText(h.text), provider: h.provider, cwd: h.cwd,
      x: slot.x, y: slot.y, w: slot.w,
    });
    frame.locked = true;
    frame.turns = [{
      q: h.text.trim(),
      a: '来自 DSH 新会话页的首轮；回答会同时写回侧栏会话与画布分区。',
      tools: 0,
    }];
    state.frames.push(frame);
    state.newFrameId = frame.id;
    addSessionFor(frame, { title: frame.title, meta: '1 轮 · 刚刚' });
    state.hero = freshHero();
    showToast('已从新会话页回到画布', '入口在画布上，所以会话直接成为新的 session 分区；首轮后运行器与目录锁定。');
    render();
  }

  function sendFirst(frameId, silent) {
    const f = frameById(frameId);
    if (!f || f.locked) return;
    if (!cwdAvailable(f.cwd)) {
      showToast('工作目录不可用', '换一个已注册的工作目录再发送。');
      render();
      return;
    }
    const q = (state.composer[f.id] || '').trim()
      || (f.from ? '如果从这条分支继续，下一步该验证什么？' : '先跑一遍基线，看看去掉重排后的召回变化。');
    f.status = 'running';
    f.locked = true;
    f.draft = false;
    f.turns.push({ q, a: '已开始。回答会从运行器流式写回这个分区。', tools: 0 });
    if (state.draft === f.id) state.draft = null;
    const s = sessionFor(f.id);
    if (s) { s.title = f.title; s.meta = '1 轮 · 刚刚'; s.blank = false; s.onCanvas = true; }
    if (!silent) {
      showToast('运行器与工作目录已锁定', '首轮已发送。模型与权限模式仍可在会话中调整；运行器不可更换。');
    }
    render();
    window.setTimeout(() => {
      const live = frameById(f.id);
      if (!live) return;
      live.status = 'idle';
      if (live.turns[0]) live.turns[0].a = '已返回第一轮结果；之后的轮次会继续写回这个分区。';
      render();
    }, 1100);
  }

  function closeEmptyFrame(frameId) {
    const f = frameById(frameId);
    if (!f || f.locked) return;
    state.frames = state.frames.filter(x => x.id !== frameId);
    // Decided in review: cancelling a blank canvas-created session before its
    // first turn deletes the session too — no unplaced orphan in the sidebar.
    state.sessions = state.sessions.filter(s => s.id !== frameId);
    if (state.draft === frameId) state.draft = null;
    showToast('空分区已取消', '空白会话一并删除；它还没有轮次，不会在侧栏留下未放置项。');
    render();
  }

  function openFork(frameId, turnIndex) {
    const f = frameById(frameId);
    if (!f || !f.turns[turnIndex]) return;
    state.modal = 'fork';
    state.fork = {
      frameId, turn: turnIndex,
      title: `分支：${short(f.turns[turnIndex].q, 12)}`,
      failure: false,
    };
    state.menu = null;
    render();
  }

  function doFork() {
    const fork = state.fork;
    const src = frameById(fork.frameId);
    if (!src) return;
    const slot = nextSlot();
    const frame = emptyFrame({
      title: fork.title.trim() || `分支：${src.title}`,
      provider: src.provider, cwd: src.cwd,
      x: slot.x, y: slot.y, w: slot.w,
      tone: 's3', inherited: true,
      from: { frame: src.id, turn: fork.turn },
    });
    state.frames.push(frame);
    state.newFrameId = frame.id;
    addSessionFor(frame, { title: frame.title, meta: `从 #${fork.turn + 1} 分支 · 尚未开始`, blank: true });
    state.modal = null;
    showToast('已创建分支会话', '源会话不变；分支边是实线，不画继承前缀。首轮后锁定运行器与目录。');
    render();
  }

  function importSession(id) {
    const s = state.sessions.find(x => x.id === id);
    if (!s || s.onCanvas) return;
    const slot = nextSlot();
    const frame = emptyFrame({
      title: s.title, provider: 'claude', cwd: s.workspace,
      x: slot.x, y: slot.y, w: slot.w, tone: 's2',
      turns: [{
        q: `导入：${s.title}`,
        a: '这是从侧边栏导入的会话，轮次来自 DSH 的 session 投影。',
        tools: 1,
      }],
    });
    frame.locked = true;
    state.frames.push(frame);
    state.newFrameId = frame.id;
    s.onCanvas = true;
    s.id = frame.id;
    state.sideMenu = null;
    showToast('已导入并接到当前画布', '导入是一次性接管；画布是 home。');
    render();
  }

  function newSidebarSession(workspaceId) {
    const ws = workspace(workspaceId) || WORKSPACES[0];
    state.sessions.unshift({
      id: `b${++seq}`, workspace: ws.id, title: '新会话',
      meta: '默认预设 · 尚未开始', onCanvas: false, blank: true,
    });
    state.sideMenu = null;
    showToast('已新建会话（DSH 默认预设）', '它不会自动加入画布；需要时在会话行的「更多」里选择「导入到画布…」。');
    render();
  }

  function backToCanvas() {
    state.hero = freshHero();
    state.menu = null;
    showToast('已返回画布', '在原生页取消或离开不会创建会话；画布保持原样。');
    render();
  }

  /* ------------------------------------------------------------------ render */

  function render() {
    renderTopbar();
    renderSidebar();
    renderStage();
    renderToast();
    renderProtobar();
    renderOverlays();
    writeUrl();
  }

  function renderTopbar() {
    const v = VARIANTS[state.variant];
    const label = state.variant === 'B' ? '在画布新建' : '新建会话';
    document.getElementById('topbarRight').innerHTML = `
      <span class="topbar-note">${esc(v.note)}</span>
      <button class="ghost-btn" data-action="import-any">从侧边栏导入</button>
      <button class="new-btn" data-action="open-create"><span class="plus">＋</span>${label}</button>
    `;
  }

  function renderSidebar() {
    const groups = WORKSPACES.filter(w => w.id !== 'bad').map(ws => {
      const rows = state.sessions.filter(s => s.workspace === ws.id);
      return `
        <div class="workspace-group">
          <div class="workspace-head">
            <span>${esc(ws.label)}</span>
            <span class="ws-path">${esc(ws.path)}</span>
            <span class="spacer"></span>
            <button class="icon-btn" data-action="sidebar-new" data-ws="${ws.id}" title="新会话（DSH 原生，默认预设）">＋</button>
          </div>
          ${rows.map(renderSideRow).join('') || '<div class="sidebar-hint" style="padding-left:8px">暂无会话</div>'}
        </div>`;
    }).join('');

    document.getElementById('sidebar').innerHTML = `
      <div class="sidebar-head">
        <span>会话</span>
        <div class="head-actions">
          <button class="icon-btn" data-action="sidebar-new" data-ws="w1" title="新会话（DSH 原生）">＋</button>
        </div>
      </div>
      <div class="sidebar-hint">侧栏新建使用 DSH 默认预设，<strong>不会自动加入画布</strong>；需要时从会话行的「更多」导入。</div>
      <div class="side-new-hint">画布的「新建会话」才会直接落到画布上。</div>
      ${groups}
      <div class="sidebar-foot"><span class="dot ${state.sessions.some(s => s.running) ? 'running' : ''}"></span><span>会话由运行器持有；画布是投影，不写 session log。</span></div>
    `;
  }

  function renderSideRow(s) {
    const open = state.sideMenu === s.id;
    const menu = open ? `
      <div class="menu">
        ${s.onCanvas
          ? `<button class="menu-item" data-action="locate-session" data-session="${esc(s.id)}"><span class="mi-main">在画布中定位</span></button>`
          : `<button class="menu-item" data-action="import-session" data-session="${esc(s.id)}"><span class="mi-main">导入到画布…<span class="mi-sub">一次性接管；当前画布成为 home</span></span></button>`}
        <button class="menu-item" data-action="open-chat" data-session="${esc(s.id)}"><span class="mi-main">在侧栏打开</span></button>
        <div class="menu-sep"></div>
        <button class="menu-item" disabled><span class="mi-main">归档</span></button>
      </div>` : '';
    return `
      <div class="side-row ${s.onCanvas ? 'is-on-canvas' : ''} ${open ? 'is-menu-open' : ''}">
        <div class="row-main">
          <div class="side-title">${esc(s.title)} ${s.onCanvas ? '<span class="canvas-glyph" title="已在画布">▣</span>' : ''}</div>
          <div class="side-meta">${esc(s.meta)}</div>
        </div>
        <button class="row-more" data-action="side-menu" data-session="${esc(s.id)}" title="更多">⋯</button>
        ${menu}
      </div>`;
  }

  function renderStage() {
    const stage = document.getElementById('stage');
    if (state.variant === 'C' && state.hero.active) {
      stage.innerHTML = renderHero();
      return;
    }
    const frames = state.frames.map(renderFrame).join('');
    const edges = renderEdges();
    const hint = state.variant === 'B'
      ? '<span class="tool-hint">双击空白处，或在顶部「在画布新建」</span>'
      : '';
    stage.innerHTML = `
      <div class="canvas-tools">
        <span class="canvas-title">会话与对话，同一张画布</span>
        <span class="canvas-sub">${state.frames.length} 个会话分区</span>
        <span class="spacer"></span>
        ${hint}
      </div>
      <div class="world-wrap">
        <div class="world" id="world">
          <svg class="edges" aria-hidden="true">${edges.paths}</svg>
          ${edges.labels}
          ${frames}
          ${renderTurnMenu()}
        </div>
      </div>
      ${state.variant === 'C' && state.toast ? '' : ''}
    `;
  }

  function frameTone(f) {
    return f.tone || 's4';
  }

  function renderFrame(f) {
    const cls = [
      'frame', frameTone(f),
      f.draft ? 'draft' : '',
      f.locked ? 'live' : '',
      state.newFrameId === f.id ? 'is-new' : '',
    ].filter(Boolean).join(' ');
    const h = frameHeight(f);
    return `
      <div class="${cls}" data-frame="${esc(f.id)}" style="left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${h}px">
        ${f.locked ? renderLockedHead(f) : renderEditableHead(f)}
        ${renderFrameBody(f)}
      </div>`;
  }

  function renderLockedHead(f) {
    const fromText = f.from ? `从第 ${f.from.turn + 1} 轮分支 · 新会话` : '';
    return `
      <div class="frame-head">
        <span class="frame-title">${esc(f.title)}</span>
        ${f.status === 'running' ? '<span class="chip teal">运行中</span>' : ''}
        <span class="chip lock">🔒 首轮后锁定</span>
        <button class="frame-collapse" title="折叠">⌃</button>
      </div>
      <div class="frame-sub">
        <span class="chip accent">◆ ${esc(providerName(f.provider))}</span>
        <span class="chip"><span class="mono">${esc(cwdPath(f.cwd))}</span></span>
        <span class="frame-meta">${esc(fromText || `${f.turns.length} 轮 · ${f.status === 'running' ? '运行中' : '空闲'}`)}</span>
      </div>`;
  }

  function renderEditableHead(f) {
    const menu = state.menu || {};
    const providerOpen = menu.kind === 'provider' && menu.frameId === f.id;
    const cwdOpen = menu.kind === 'cwd' && menu.frameId === f.id;
    const advOpen = menu.kind === 'advanced' && menu.frameId === f.id;
    const fromText = f.from ? `从第 ${f.from.turn + 1} 轮分支 · 新会话` : '';

    const providerChip = f.inherited
      ? `<span class="chip accent">${esc(providerName(f.provider))}</span>`
      : `<div class="chip-wrap">
           <button class="select-chip" data-action="menu" data-menu="provider" data-frame="${esc(f.id)}">◆ ${esc(providerName(f.provider))} ▾</button>
           ${providerOpen ? providerMenuHTML(f.provider, 'pick-frame-provider', f.id) : ''}
         </div>`;
    const cwdChip = f.inherited
      ? `<span class="chip"><span class="mono">${esc(cwdPath(f.cwd))}</span></span>`
      : `<div class="chip-wrap">
           <button class="select-chip ${!cwdAvailable(f.cwd) ? 'is-error' : ''}" data-action="menu" data-menu="cwd" data-frame="${esc(f.id)}">
             <span class="mono">${esc(cwdPath(f.cwd))}</span> ▾
           </button>
           ${cwdOpen ? cwdMenuHTML(f.cwd, 'pick-frame-cwd', f.id) : ''}
         </div>`;

    return `
      <div class="frame-head">
        <input class="draft-title" data-bind="frame-title" data-frame="${esc(f.id)}" value="${esc(f.title)}" placeholder="未命名会话" />
        ${f.draft ? '<span class="chip warm">草稿</span>' : '<span class="chip">待开始</span>'}
        ${f.inherited ? '<span class="chip warm">继承自源会话</span>' : ''}
        <button class="frame-collapse" title="折叠">⌃</button>
      </div>
      <div class="frame-sub">
        ${providerChip}
        ${cwdChip}
        <div class="chip-wrap">
          <button class="icon-btn" data-action="menu" data-menu="advanced" data-frame="${esc(f.id)}" title="高级选项">⋯</button>
          ${advOpen ? advancedMenuHTML(f) : ''}
        </div>
        <span class="frame-meta">${esc(fromText || '首轮开始后锁定运行器与目录')}</span>
        <span class="spacer"></span>
        <button class="icon-btn" data-action="close-empty" data-frame="${esc(f.id)}" title="移除分区">✕</button>
      </div>
      ${!cwdAvailable(f.cwd) ? `<div class="frame-error">工作目录 ${esc(cwdPath(f.cwd))} 未注册；换一个目录后才能发送。</div>` : ''}`;
  }

  function renderFrameBody(f) {
    if (f.turns.length === 0) {
      const locked = f.locked;
      return `
        <div class="frame-body">
          <div class="empty-root ${locked ? 'is-locked' : ''}">
            <div class="empty-title">${f.from ? '新会话已就绪' : '这个会话还没有问题'}</div>
            <div class="empty-hint">${f.from
              ? '上游链已经在画布上；这里只显示新会话自己的轮次。首轮开始后，运行器与目录锁定。'
              : '从画布拖入材料，或在下面写下第一个问题。首轮开始后，运行器与工作目录锁定。'}</div>
            ${f.from ? '<div class="branch-note">分支不复制文件历史；要回退文件请用「重做」。分支边是实线，不画继承前缀。</div>' : ''}
            ${locked ? '' : `
              <div class="composer-row">
                <input data-bind="composer" data-frame="${esc(f.id)}" value="${esc(state.composer[f.id] || '')}" placeholder="写下第一个问题…" ${!cwdAvailable(f.cwd) ? 'disabled' : ''} />
                <button class="send-btn" data-action="send-first" data-frame="${esc(f.id)}" ${!cwdAvailable(f.cwd) ? 'disabled' : ''}>↑</button>
              </div>
              <div class="context-line"><span class="frozen">将发送 0 tokens · 0 项</span><span>可挂注入边；发送时冻结源</span></div>
            `}
          </div>
        </div>`;
    }

    const nodes = f.turns.map((t, i) => {
      const r = nodeRect(f, i);
      return `
        <div class="node turn agent ${t.pending ? 'is-pending' : ''} ${f.from ? 'is-fork' : ''}"
             style="left:16px;top:${r.y - f.y}px;width:${r.w}px;height:${r.h}px">
          <div class="node-head">
            <span class="node-turn-no">#${i + 1}</span>
            <span class="chip ${t.pending ? 'warm' : ''}">${t.pending ? '待发送' : '完成'}</span>
            <button class="node-menu-btn" data-action="turn-menu" data-frame="${esc(f.id)}" data-turn="${i}" title="更多">⋯</button>
          </div>
          <div class="node-body">
            <div class="headline">${esc(t.q)}</div>
            <div class="detail">${esc(t.a)}</div>
            <div class="node-tools"><span class="tool-chip">${t.tools} 次工具调用</span>${t.pending ? '<span>可挂注入边</span>' : ''}</div>
          </div>
        </div>`;
    }).join('');

    return `<div class="frame-body">${nodes}</div>`;
  }

  function renderEdges() {
    const paths = [];
    const labels = [];
    state.frames.filter(f => f.from).forEach(f => {
      const src = frameById(f.from.frame);
      if (!src || !src.turns[f.from.turn] || f.turns.length === 0) return;
      const a = nodeRect(src, f.from.turn);
      const b = nodeRect(f, 0);
      const sx = a.x + a.w, sy = a.y + 46;
      const ex = b.x, ey = b.y + 46;
      const d = `M${sx},${sy} C${sx + 70},${sy} ${ex - 70},${ey} ${ex},${ey}`;
      paths.push(`<path class="edge-path fork" d="${d}" marker-end="url(#arrow-fork)" />`);
      labels.push(`<div class="edge-label" style="left:${(sx + ex) / 2}px;top:${(sy + ey) / 2}px">分支 · 新会话</div>`);
    });
    return { paths: paths.join(''), labels: labels.join('') };
  }

  function renderTurnMenu() {
    const m = state.menu;
    if (!m || m.kind !== 'turn') return '';
    const f = frameById(m.frameId);
    if (!f || !f.turns[m.turn]) return '';
    const r = nodeRect(f, m.turn);
    const x = Math.min(f.x + f.w - 190, r.x + r.w - 190);
    const y = r.y + 58;
    return `
      <div class="menu turn-menu" style="left:${x}px;top:${y}px">
        <button class="menu-item" data-action="open-fork" data-frame="${esc(f.id)}" data-turn="${m.turn}">
          <span class="mi-main">从这轮分支…<span class="mi-sub">新会话；源会话不变；实线连接</span></span>
        </button>
        <button class="menu-item" disabled><span class="mi-main">注入到下一轮…<span class="mi-sub">点线；发送时冻结源（ticket #14）</span></span></button>
        <button class="menu-item" disabled><span class="mi-main">查看轮次详情</span></button>
      </div>`;
  }

  function providerMenuHTML(current, action, frameId) {
    return `<div class="menu">
      <div class="menu-head">运行器 · 首轮后锁定</div>
      ${PROVIDERS.map(p => `
        <button class="menu-item" ${p.available ? `data-action="${action}" data-frame="${esc(frameId)}" data-provider="${p.id}"` : 'disabled'}>
          <span class="mi-main">${esc(p.name)}<span class="mi-sub">${esc(p.sub)}</span></span>
          ${p.id === current ? '<span class="mi-check">✓</span>' : ''}
        </button>`).join('')}
    </div>`;
  }

  function cwdMenuHTML(current, action, frameId) {
    return `<div class="menu">
      <div class="menu-head">工作目录 · 首轮后锁定</div>
      ${WORKSPACES.map(w => `
        <button class="menu-item" data-action="${action}" data-frame="${esc(frameId)}" data-cwd="${w.id}">
          <span class="mi-main"><span class="mono">${esc(w.path)}</span><span class="mi-sub">${w.available ? esc(w.label) : '未注册 · 选择后不能创建'}</span></span>
          ${w.id === current ? '<span class="mi-check">✓</span>' : ''}
        </button>`).join('')}
    </div>`;
  }

  function advancedMenuHTML(f) {
    return `<div class="menu" style="min-width:270px;left:auto;right:0">
      <div class="menu-head">高级 · 创建后仍可修改</div>
      <div style="padding:4px 8px 8px">
        <label class="field-label">模型</label>
        <select class="select" data-bind="frame-model" data-frame="${esc(f.id)}">
          ${MODELS.map(m => `<option value="${m}" ${m === f.model ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
        <label class="field-label" style="margin-top:8px">权限模式</label>
        <select class="select" data-bind="frame-perm" data-frame="${esc(f.id)}">
          ${PERMS.map(([id, label]) => `<option value="${id}" ${id === f.perm ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
        <p class="field-hint">运行器即 agent preset；本期只有 Claude。模型与权限模式随会话走，可随时切换。</p>
      </div>
    </div>`;
  }

  /* ---------------------------------------------------------------- dialogs */

  function renderCreateDialog() {
    const f = state.form;
    const dup = f.title.trim() && state.sessions.some(s => s.title === f.title.trim());
    const cwdOpen = state.menu && state.menu.kind === 'form-cwd';
    return `
      <div class="overlay" data-action="overlay-close">
        <div class="dialog create-dialog" role="dialog" aria-modal="true">
          <div class="dialog-head">
            <div>
              <h2>新建会话</h2>
              <p>会话是画布上的一等分组。运行器与工作目录首轮后锁定；模型与权限模式可随时调整。</p>
            </div>
            <button class="icon-btn" data-action="close-create" title="关闭">✕</button>
          </div>
          <div class="dialog-body">
            <div class="field">
              <label class="field-label" for="ns-title">标题 <span class="opt">可选 · 标题不唯一</span></label>
              <input id="ns-title" class="text-input" data-bind="form-title" value="${esc(f.title)}" placeholder="未命名会话 · 也可以用第一句话命名" />
              ${dup ? '<div class="field-warn">已有同名会话。标题可以重复，画布用分区与 id 区分，不会阻止创建。</div>' : ''}
            </div>

            <div class="field">
              <div class="field-label">运行器 <span class="field-note">本期仅一个可用；首轮后锁定</span></div>
              <div class="provider-grid">
                ${PROVIDERS.map(p => `
                  <button class="provider-card ${p.id === f.provider ? 'is-on' : ''}" ${p.available ? `data-action="pick-provider" data-provider="${p.id}"` : 'disabled'}>
                    <span class="provider-icon">${p.icon}</span>
                    <span class="provider-main"><strong>${esc(p.name)}</strong><small>${esc(p.sub)}</small></span>
                    ${p.id === f.provider ? '<span class="provider-check">✓</span>' : ''}
                  </button>`).join('')}
              </div>
            </div>

            <div class="field">
              <div class="field-label">工作目录 <span class="field-note">首轮后锁定</span></div>
              <div class="chip-wrap">
                <button class="select-chip ${!cwdAvailable(f.cwd) ? 'is-error' : ''}" data-action="menu" data-menu="form-cwd">
                  <span class="mono">${esc(cwdPath(f.cwd))}</span> ▾
                </button>
                ${cwdOpen ? cwdMenuHTML(f.cwd, 'pick-form-cwd', '') : ''}
              </div>
              ${!cwdAvailable(f.cwd) ? '<div class="field-error">这个目录未注册，无法创建会话。换一个已注册的工作区。</div>' : ''}
              <p class="field-hint">provider 与目录在首轮开始前仍可修改；首轮发送后由 DSH 锁定。</p>
            </div>

            <details class="advanced" ${f.advanced ? 'open' : ''}>
              <summary>高级选项 <span class="field-note">创建后仍可修改</span></summary>
              <div class="advanced-grid">
                <div class="field">
                  <label class="field-label">模型</label>
                  <select class="select" data-bind="form-model">
                    ${MODELS.map(m => `<option value="${m}" ${m === f.model ? 'selected' : ''}>${m}</option>`).join('')}
                  </select>
                </div>
                <div class="field">
                  <label class="field-label">权限模式</label>
                  <select class="select" data-bind="form-perm">
                    ${PERMS.map(([id, label]) => `<option value="${id}" ${id === f.perm ? 'selected' : ''}>${label}</option>`).join('')}
                  </select>
                </div>
              </div>
              <p class="field-hint" style="padding:0 10px 10px">不在这里选 preset：运行器本身就是 preset。模型与权限模式可随会话切换。</p>
            </details>

            ${f.failure ? `<div class="callout" style="margin-top:12px">创建失败：运行器当前不可用（模拟）。会话没有创建；参数保留，可以重试。</div>` : ''}
          </div>
          <div class="dialog-foot">
            <span class="foot-note">创建后先出现空分区；首轮发送后才锁定运行器与目录。</span>
            <div class="foot-actions">
              <button class="btn ghost" data-action="close-create">取消</button>
              <button class="btn primary" data-action="create-session" ${!cwdAvailable(f.cwd) ? 'disabled' : ''}>${f.failure ? '重试创建' : '创建会话'}</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  function renderForkDialog() {
    const src = frameById(state.fork.frameId);
    if (!src) return '';
    const t = src.turns[state.fork.turn];
    return `
      <div class="overlay" data-action="overlay-close">
        <div class="dialog fork-dialog" role="dialog" aria-modal="true">
          <div class="dialog-head">
            <div>
              <h2>从第 ${state.fork.turn + 1} 轮分支</h2>
              <p>源会话不变。分支是一个新会话：工作目录与运行器继承自源会话，边是实线，不画继承前缀。</p>
            </div>
            <button class="icon-btn" data-action="close-fork" title="关闭">✕</button>
          </div>
          <div class="dialog-body">
            <div class="source-card">
              <div class="eyebrow">源轮 · 第 ${state.fork.turn + 1} 轮</div>
              <div class="headline" style="margin-top:4px">${esc(t.q)}</div>
              <div class="detail">${esc(t.a)}</div>
            </div>
            <div class="field">
              <label class="field-label" for="fork-title">新会话标题</label>
              <input id="fork-title" class="text-input" data-bind="fork-title" value="${esc(state.fork.title)}" />
            </div>
            <div class="inherit-row">
              <span class="chip accent">◆ ${esc(providerName(src.provider))}</span>
              <span class="chip"><span class="mono">${esc(cwdPath(src.cwd))}</span></span>
              <span class="chip lock">🔒 继承并锁定</span>
            </div>
            <p class="field-hint">分支不复制 file-history；需要回退文件请用「重做」（fork + rewind）。分支会话的首轮开始后，其余参数同样锁定。</p>
          </div>
          <div class="dialog-foot">
            <span class="foot-note">这里没有 provider / 目录选择器 —— 分支继承源会话。</span>
            <div class="foot-actions">
              <button class="btn ghost" data-action="close-fork">取消</button>
              <button class="btn primary" data-action="confirm-fork">创建分支</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  /* ------------------------------------------------------------------- hero */

  function renderHero() {
    const h = state.hero;
    const cwdOpen = state.menu && state.menu.kind === 'hero-cwd';
    const provOpen = state.menu && state.menu.kind === 'hero-provider';
    return `
      <div class="hero-page">
        <div class="hero-top">
          <button class="ghost-btn" data-action="back-to-canvas">← 返回画布</button>
          <span class="hero-note">DSH 原生新会话页 · 画布在后台保留</span>
        </div>
        <div class="hero-center">
          <div class="hero-title">今天想研究什么？</div>
          <div class="hero-sub">这是 DSH 自带的新任务页；预设与工作目录在这里选定，首轮后锁定。</div>
          <div class="hero-composer">
            <textarea data-bind="hero-text" placeholder="描述你的任务…">${esc(h.text)}</textarea>
            <div class="hero-controls">
              <div class="chip-wrap">
                <button class="select-chip" data-action="menu" data-menu="hero-provider">◆ ${esc(providerName(h.provider))} ▾</button>
                ${provOpen ? providerMenuHTML(h.provider, 'pick-hero-provider', '') : ''}
              </div>
              <div class="chip-wrap">
                <button class="select-chip ${!cwdAvailable(h.cwd) ? 'is-error' : ''}" data-action="menu" data-menu="hero-cwd">
                  <span class="mono">${esc(cwdPath(h.cwd))}</span> ▾
                </button>
                ${cwdOpen ? cwdMenuHTML(h.cwd, 'pick-hero-cwd', '') : ''}
              </div>
              <span class="spacer"></span>
              <button class="btn primary" data-action="native-send">发送</button>
            </div>
          </div>
          ${h.error ? `<div class="callout" style="width:640px;max-width:100%;margin:0">${esc(h.error)}</div>` : ''}
          <div class="hero-hint">从这里创建的会话会直接回到画布，成为新的 session 分区 —— 因为入口在画布上。<br />侧边栏原生「新会话」不同：它留在侧栏，需要手动导入。</div>
        </div>
      </div>`;
  }

  /* ---------------------------------------------------------------- toast/proto */

  function renderToast() {
    const el = document.getElementById('toast');
    if (!state.toast) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = `${esc(state.toast.msg)}${state.toast.sub ? `<span class="toast-sub">${esc(state.toast.sub)}</span>` : ''}`;
  }

  function renderProtobar() {
    document.getElementById('variantKey').textContent = state.variant;
    document.getElementById('variantName').textContent = VARIANTS[state.variant].name;
  }

  /* ---------------------------------------------------------------- overlays */

  function renderOverlays() {
    let host = document.getElementById('overlayHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'overlayHost';
      document.body.appendChild(host);
    }
    host.innerHTML = [
      state.modal === 'create' ? renderCreateDialog() : '',
      state.modal === 'fork' ? renderForkDialog() : '',
    ].join('');
  }

  function renderAll() { render(); }

  /* ----------------------------------------------------------------- events */

  function closeMenus() {
    state.menu = null;
    state.sideMenu = null;
  }

  document.addEventListener('click', e => {
    const scene = e.target.closest('[data-scene]');
    if (scene) {
      setScenario(scene.dataset.scene);
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    const action = actionEl ? actionEl.dataset.action : null;

    // Clicking outside a menu closes it; don't let the click fall through to
    // other handlers.
    if (!actionEl && state.menu && !e.target.closest('.menu')) {
      state.menu = null;
      renderAll();
      return;
    }
    if (!actionEl && state.sideMenu && !e.target.closest('.menu')) {
      state.sideMenu = null;
      renderAll();
      return;
    }
    if (!action) return;

    switch (action) {
      case 'overlay-close':
        if (e.target.closest('.dialog')) break;
        if (state.modal) { state.modal = null; renderAll(); }
        break;
      case 'close-create':
        state.modal = null; state.menu = null; renderAll();
        break;
      case 'close-fork':
        state.modal = null; renderAll();
        break;
      case 'open-create':
        if (state.variant === 'B') createDraft();
        else if (state.variant === 'C') openHero();
        else openCreateModal();
        break;
      case 'pick-provider':
        state.form.provider = actionEl.dataset.provider;
        state.form.failure = false;
        renderAll();
        break;
      case 'pick-form-cwd':
        state.form.cwd = actionEl.dataset.cwd;
        state.form.invalid = !cwdAvailable(state.form.cwd);
        state.form.failure = false;
        state.menu = null;
        renderAll();
        break;
      case 'create-session':
        commitForm(false);
        break;
      case 'menu': {
        const kind = actionEl.dataset.menu;
        const frameId = actionEl.dataset.frame || null;
        const same = state.menu && state.menu.kind === kind && state.menu.frameId === frameId;
        state.menu = same ? null : { kind, frameId };
        state.sideMenu = null;
        renderAll();
        break;
      }
      case 'pick-frame-provider': {
        const f = frameById(actionEl.dataset.frame);
        if (f) f.provider = actionEl.dataset.provider;
        state.menu = null;
        renderAll();
        break;
      }
      case 'pick-frame-cwd': {
        const f = frameById(actionEl.dataset.frame);
        if (f) f.cwd = actionEl.dataset.cwd;
        state.menu = null;
        renderAll();
        break;
      }
      case 'pick-hero-provider':
        state.hero.provider = actionEl.dataset.provider;
        state.menu = null;
        state.hero.error = null;
        renderAll();
        break;
      case 'pick-hero-cwd':
        state.hero.cwd = actionEl.dataset.cwd;
        state.menu = null;
        state.hero.error = cwdAvailable(state.hero.cwd) ? null : '工作目录不可用：请选择一个已注册的工作区。';
        renderAll();
        break;
      case 'send-first':
        sendFirst(actionEl.dataset.frame, false);
        break;
      case 'close-empty':
        closeEmptyFrame(actionEl.dataset.frame);
        break;
      case 'turn-menu': {
        const frameId = actionEl.dataset.frame;
        const turn = Number(actionEl.dataset.turn);
        const same = state.menu && state.menu.kind === 'turn'
          && state.menu.frameId === frameId && state.menu.turn === turn;
        state.menu = same ? null : { kind: 'turn', frameId, turn };
        renderAll();
        break;
      }
      case 'open-fork':
        openFork(actionEl.dataset.frame, Number(actionEl.dataset.turn));
        break;
      case 'confirm-fork':
        doFork();
        break;
      case 'side-menu': {
        const id = actionEl.dataset.session;
        state.sideMenu = state.sideMenu === id ? null : id;
        state.menu = null;
        renderAll();
        break;
      }
      case 'import-session':
        importSession(actionEl.dataset.session);
        break;
      case 'locate-session': {
        const f = frameById(actionEl.dataset.session);
        state.newFrameId = f ? f.id : null;
        state.sideMenu = null;
        if (f) state.toast = { msg: `已定位到「${f.title}」`, sub: '画布上的分区已高亮。' };
        renderAll();
        break;
      }
      case 'open-chat':
        state.sideMenu = null;
        state.toast = { msg: '模拟：在侧栏打开会话', sub: '原生会话视图由 DSH 持有；画布不复制聊天 UI。' };
        renderAll();
        break;
      case 'sidebar-new':
        newSidebarSession(actionEl.dataset.ws);
        break;
      case 'back-to-canvas':
        backToCanvas();
        break;
      case 'native-send':
        commitNative(true);
        break;
      case 'import-any':
        state.toast = { msg: '从侧边栏的会话行「更多」导入', sub: '侧栏新建的会话不会自动上画布 —— 由你决定哪些会话需要画布。' };
        renderAll();
        break;
      default:
        break;
    }
  });

  // Inputs update state without re-rendering, so typing never loses focus.
  document.addEventListener('input', e => {
    const el = e.target.closest('[data-bind]');
    if (!el) return;
    const bind = el.dataset.bind;
    if (bind === 'form-title') state.form.title = el.value;
    else if (bind === 'fork-title') state.fork.title = el.value;
    else if (bind === 'frame-title') { const f = frameById(el.dataset.frame); if (f) f.title = el.value; }
    else if (bind === 'composer') state.composer[el.dataset.frame] = el.value;
    else if (bind === 'hero-text') state.hero.text = el.value;
    else if (bind === 'form-model') state.form.model = el.value;
    else if (bind === 'form-perm') state.form.perm = el.value;
    else if (bind === 'frame-model') { const f = frameById(el.dataset.frame); if (f) f.model = el.value; }
    else if (bind === 'frame-perm') { const f = frameById(el.dataset.frame); if (f) f.perm = el.value; }
  });

  // Title changes re-render (duplicate hint / header text) after the field is
  // committed, not on every keystroke.
  document.addEventListener('change', e => {
    const el = e.target.closest('[data-bind]');
    if (!el) return;
    const bind = el.dataset.bind;
    if (bind === 'form-title') { state.form.title = el.value; renderAll(); }
    else if (bind === 'frame-title') {
      const f = frameById(el.dataset.frame);
      if (f) { f.title = el.value; if (f.id === state.draft) renderAll(); }
    }
  });

  document.addEventListener('dblclick', e => {
    if (state.variant !== 'B') return;
    if (e.target.closest('.frame, .menu, .protobar, .topbar, .sidebar, .dialog, .overlay')) return;
    if (!e.target.closest('#stage, .world-wrap, .world')) return;
    createDraft();
  });

  document.addEventListener('keydown', e => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
    if (e.key === 'Escape') {
      if (state.modal) { state.modal = null; renderAll(); return; }
      if (state.menu || state.sideMenu) { closeMenus(); renderAll(); return; }
      if (state.hero.active) { backToCanvas(); return; }
      return;
    }
    if (typing) return;
    if (e.key === 'ArrowLeft') cycleVariant(-1);
    if (e.key === 'ArrowRight') cycleVariant(1);
  });

  document.getElementById('prevVariant').addEventListener('click', () => cycleVariant(-1));
  document.getElementById('nextVariant').addEventListener('click', () => cycleVariant(1));

  function cycleVariant(delta) {
    const keys = Object.keys(VARIANTS);
    const i = (keys.indexOf(state.variant) + delta + keys.length) % keys.length;
    state.variant = keys[i];
    state.scenario = 'reset';
    resetBase();
    renderAll();
  }

  /* ------------------------------------------------------------------- boot */

  readUrl();
  renderAll();
})();
