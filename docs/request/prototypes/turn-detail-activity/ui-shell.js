/* PROTOTYPE, throwaway. Ticket #11 — canvas shell, frames, nodes, chrome. */

function frameStatusLabel(session) {
  if (session.status === 'locked') return { label: '只读快照', cls: 'is-lock' };
  if (session.status === 'running') return { label: '运行中', cls: 'is-agent' };
  if (session.status === 'waiting') return { label: '等待审批', cls: 'is-wait' };
  if (session.status === 'error') return { label: '失败', cls: 'is-wait' };
  return { label: '已完成', cls: '' };
}

function renderSidebar() {
  const list = byId('#sidebarList');
  const pending = allPending();
  list.innerHTML = data.sessions.map((s) => {
    const p = pending.find((x) => x.session.id === s.id);
    const isJump = state.jump === s.id;
    const turns = s.turns.filter((t) => !t.isPending).length;
    return '<div class="side-row is-on-canvas ' + (p ? 'is-attention ' : '') + (isJump ? 'is-jump' : '') + '" '
      + 'data-action="open-session" data-session="' + s.id + '">'
      + '<div class="side-title">' + esc(s.title)
      + (p ? '<span class="status-dot dot-wait" title="有审批等待处理"></span>' : '')
      + '</div>'
      + '<div class="side-meta">'
      + '<span class="side-tag is-agent">Claude</span>'
      + '<span>' + turns + ' 轮</span>'
      + '<span>' + esc(s.cost) + '</span>'
      + (s.origin === 'imported' ? '<span class="side-tag">导入</span>' : '')
      + (p ? '<span class="side-tag is-warn">审批</span>' : '')
      + '</div>'
      + '</div>';
  }).join('');
}

function nodeHtml(session, turn) {
  if (turn.isPending) {
    return '<article class="node is-pending" data-node="' + turn.id + '" data-session="' + session.id + '">'
      + '<div class="node-head"><span class="node-idx">' + turn.index + '</span>'
      + '<span class="node-status">待输入</span></div>'
      + '<div class="node-q">下一步输入</div>'
      + '<div class="node-a">pending turn · 归画布所有</div>'
      + '<div class="node-chips"><span class="nchip">0 tokens · 0 项</span></div>'
      + '</article>';
  }
  const st = statusOf(turn);
  const pending = pendingApproval(turn);
  const tools = toolsOf(turn).length;
  const files = filesOf(turn).length;
  const cls = ['node', 'is-agent', state.selected === turn.id ? 'is-selected' : '', pending ? 'is-attention' : ''].join(' ');
  const u = turn.usage;
  return '<article class="' + cls + '" data-node="' + turn.id + '" data-session="' + session.id + '">'
    + (pending ? '<span class="node-badge">1</span>' : '')
    + '<div class="node-head"><span class="node-idx">' + turn.index + '</span>'
    + '<span class="node-status ' + st.cls + '">' + st.label + '</span></div>'
    + '<div class="node-q">' + esc(turn.title) + '</div>'
    + '<div class="node-a">' + esc(turn.a || (turn.status === 'running' ? '正在运行…' : '')) + '</div>'
    + '<div class="node-chips">'
    + '<span class="nchip is-accent">' + tools + ' tools</span>'
    + (files ? '<span class="nchip">' + files + ' files</span>' : '')
    + '<span class="nchip">' + fmtTok(u.input + u.output) + ' tok</span>'
    + '<span class="nchip">' + fmtCost(u.cost) + '</span>'
    + (pending ? '<span class="nchip is-warn">等待审批</span>' : '')
    + '</div>'
    + (turn.status === 'error' || turn.status === 'stopped' ? '<div class="node-more">本轮未完成；点开查看错误</div>' : '')
    + '</article>';
}

function frameHtml(session) {
  const fst = frameStatusLabel(session);
  const primary = session.turns.find((t) => !t.isPending && (t.id === data.primary.id));
  const p = allPending().find((x) => x.session.id === session.id);
  return '<section class="frame ' + (session.origin === 'imported' ? 'is-live' : '') + ' ' + (session.status === 'locked' ? 'is-locked' : '') + '" '
    + 'style="left:' + session.left + 'px;top:' + session.top + 'px;width:' + session.width + 'px">'
    + '<div class="frame-head">'
    + '<div><div class="frame-title">' + esc(session.title) + '</div>'
    + '<div class="frame-sub"><span>' + esc(session.cwd) + '</span><span>·</span><span>' + session.turns.filter((t) => !t.isPending).length + ' 轮</span></div></div>'
    + '<div class="frame-cost">' + esc(session.cost) + '</div>'
    + '<div class="frame-sub" style="flex-basis:100%">'
    + '<span class="frame-chip is-agent">Claude SDK</span>'
    + (session.origin === 'imported' ? '<span class="frame-chip">导入 · g1</span>' : '<span class="frame-chip">新建</span>')
    + '<span class="frame-chip ' + fst.cls + '">' + fst.label + '</span>'
    + (p ? '<span class="frame-chip is-wait">1 个审批等待</span>' : '')
    + (session.status === 'locked' ? '<span class="frame-chip is-lock">锁定</span>' : '')
    + '</div>'
    + '</div>'
    + '<div class="frame-nodes">' + session.turns.map((t) => nodeHtml(session, t)).join('') + '</div>'
    + '</section>';
}

function renderWorld() {
  const world = byId('#world');
  world.classList.toggle('is-map', state.zoom === 'map');
  world.innerHTML = '<svg class="edges" id="edges"></svg>' + data.sessions.map(frameHtml).join('');
}

function drawEdges() {
  const svg = byId('#edges');
  const world = byId('#world');
  if (!svg || !world) return;
  const wr = world.getBoundingClientRect();
  const at = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left - wr.left, right: r.right - wr.left, top: r.top - wr.top, bottom: r.bottom - wr.top, cx: r.left - wr.left + r.width / 2 };
  };
  let out = '';
  data.sessions.forEach((s) => {
    const nodes = [...world.querySelectorAll('.node[data-session="' + s.id + '"]')];
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = at(nodes[i]);
      const b = at(nodes[i + 1]);
      const x1 = a.cx, y1 = a.bottom, x2 = b.cx, y2 = b.top;
      out += '<path class="edge-path" d="M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + (y1 + 14) + ', ' + x2 + ' ' + (y2 - 14) + ', ' + x2 + ' ' + y2 + '" marker-end="url(#arrow-cont)"/>';
    }
  });
  const src = world.querySelector('[data-node="s1-2"]');
  const dst = world.querySelector('[data-node="s2-1"]');
  if (src && dst) {
    const a = at(src);
    const b = at(dst);
    const x1 = a.right, y1 = (a.top + a.bottom) / 2, x2 = b.left, y2 = (b.top + b.bottom) / 2;
    const mx = (x1 + x2) / 2;
    out += '<path class="edge-path" d="M ' + x1 + ' ' + y1 + ' C ' + mx + ' ' + y1 + ', ' + mx + ' ' + y2 + ', ' + x2 + ' ' + y2 + '" marker-end="url(#arrow-cont)"/>';
  }
  svg.innerHTML = out;
  svg.setAttribute('height', world.scrollHeight);
}

function renderAttention() {
  const bar = byId('#attentionBar');
  const pending = allPending();
  if (!pending.length) {
    bar.hidden = true;
    return;
  }
  const p = pending[0];
  bar.hidden = false;
  bar.innerHTML = '<span class="att-dot"></span>'
    + '<b>' + pending.length + ' 个审批等待处理</b>'
    + '<span>' + esc(p.session.title) + ' · 第 ' + p.turn.index + ' 轮 · ' + esc(p.approval.tool) + ' ' + esc(p.approval.target) + '</span>'
    + '<button class="btn" data-action="locate-approval" data-node="' + p.turn.id + '">定位到轮次</button>';
}

function renderChrome() {
  const v = VARIANTS.find((x) => x.key === state.variant);
  byId('#variantLabel').textContent = state.variant + ' · ' + v.name;
  byId('#scenarioButtons').innerHTML = SCENARIOS.map((s) =>
    '<button class="proto-state ' + (state.scenario === s.key ? 'is-on' : '') + '" data-action="set-scenario" data-scenario="' + s.key + '">' + s.label + '</button>'
  ).join('');
  document.querySelectorAll('.zoom-btn').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.zoom === state.zoom);
  });
  const sub = byId('#canvasSub');
  if (sub) {
    sub.textContent = state.zoom === 'map'
      ? '地图层 · 点击轮次看摘要；打开详情回到工作层'
      : '工作层 · 点击轮次查看详情';
  }
}

function renderSummary() {
  const pop = byId('#summaryPop');
  const turn = currentTurn();
  if (state.zoom !== 'map' || !turn || turn.isPending) {
    pop.hidden = true;
    return;
  }
  const session = findTurn(turn.id).session;
  const pending = pendingApproval(turn);
  const u = turn.usage;
  const tools = toolsOf(turn).length;
  const files = filesOf(turn).length;
  pop.innerHTML = '<div class="sp-kicker">' + esc(session.title) + ' · 第 ' + turn.index + ' 轮 · ' + statusOf(turn).label + '</div>'
    + '<div class="sp-q">' + esc(turn.title) + '</div>'
    + '<div class="sp-a">' + esc(turn.a || (turn.status === 'running' ? '正在运行…' : '')) + '</div>'
    + '<div class="sp-chips"><span class="chip is-accent">' + tools + ' tools</span>'
    + (files ? '<span class="chip">' + files + ' files</span>' : '')
    + '<span class="chip is-mono">' + fmtTok(u.input + u.output) + ' tok</span>'
    + '<span class="chip is-mono">' + fmtCost(u.cost) + '</span></div>'
    + (pending ? '<div class="sp-attention">⚠ 1 个审批等待处理<span class="spacer"></span><button class="mini-btn" data-action="locate-approval" data-node="' + turn.id + '">去处理</button></div>' : '')
    + '<div class="sp-actions"><button class="btn is-primary" data-action="open-detail">打开详情</button>'
    + '<button class="btn" data-action="open-session" data-session="' + session.id + '">在会话中打开</button></div>';
  pop.hidden = false;
  const node = document.querySelector('[data-node="' + state.selected + '"]');
  const stage = byId('#stage');
  if (!node) {
    pop.hidden = true;
    return;
  }
  const nr = node.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  let left = nr.right - sr.left + 10;
  if (left + 318 > sr.width - 12) left = nr.left - sr.left - 320;
  if (left < 8) left = 8;
  let top = nr.top - sr.top;
  if (top + 230 > sr.height - 12) top = Math.max(8, sr.height - 242);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

function updateTitle() {
  const n = allPending().length;
  document.title = (n ? '(' + n + ') 审批等待 · ' : '') + '原型 · 会话轮次详情与工具活动视图';
}

function render() {
  renderSidebar();
  renderWorld();
  renderAttention();
  renderPanel();
  renderSummary();
  renderChrome();
  updateTitle();
  drawEdges();
  if (state.variant === 'C') requestAnimationFrame(scrollFilmIntoView);
}
