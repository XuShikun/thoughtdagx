/* PROTOTYPE, throwaway. Ticket #11 — interactions. No host calls. */

let toastTimer = null;

function toast(msg, kind) {
  const t = byId('#toast');
  t.textContent = msg;
  t.className = 'toast' + (kind ? ' is-' + kind : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2400);
}

function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) { /* fall through */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

function openModal(html) {
  byId('#modalBody').innerHTML = html;
  byId('#modal').hidden = false;
}

function closeModal() {
  byId('#modal').hidden = true;
  byId('#modalBody').innerHTML = '';
}

function selectNode(id) {
  const hit = findTurn(id);
  if (!hit) return;
  if (hit.turn.isPending) {
    toast('该轮次尚未发送；待输入轮次归画布所有', 'warn');
    return;
  }
  state.selected = id;
  state.panelOpen = true;
  state.filmIndex = null;
  persist();
  render();
}

function syncSessionStatus(session) {
  const turns = session.turns.filter((t) => !t.isPending);
  if (turns.some((t) => t.status === 'waiting')) session.status = 'running';
  else if (turns.some((t) => t.status === 'running')) session.status = 'running';
  else if (turns.some((t) => t.status === 'error' || t.status === 'stopped')) session.status = 'error';
  else session.status = 'done';
}

function findApproval(id) {
  for (const s of data.sessions) {
    for (const t of s.turns) {
      for (const ev of t.events) {
        if (ev.kind === 'approval' && ev.id === id) return { session: s, turn: t, approval: ev };
      }
    }
  }
  return null;
}

function findTool(id) {
  for (const s of data.sessions) {
    for (const t of s.turns) {
      for (const ev of t.events) {
        if (ev.kind === 'tool' && ev.id === id) return ev;
      }
    }
  }
  return null;
}

function approve(id, outcome) {
  const hit = findApproval(id);
  if (!hit) return;
  const { session, turn, approval } = hit;
  approval.status = 'resolved';
  approval.outcome = outcome;
  approval.decidedAt = nowStamp();
  state.selected = turn.id;
  state.panelOpen = true;
  state.filmIndex = null;

  if (outcome === 'rejected') {
    turn.status = 'done';
    turn.endedAt = nowStamp();
    turn.a = '已拒绝写入；本轮结束，未修改文件。';
    turn.events.push({ kind: 'text', id: 'tx_rej', text: turn.a, stamp: nowStamp() });
    syncSessionStatus(session);
    render();
    toast('已拒绝 · 本轮结束，未写入文件', 'warn');
    return;
  }

  turn.status = 'running';
  turn.title = turn.title.replace('等待写入确认', '写入修复并验证');
  syncSessionStatus(session);
  render();
  toast('已批准 · 轮次恢复运行');
  setTimeout(() => {
    const w = tool('t_w_' + turn.id, 'Write', 'src/export/csv.ts', 'write src/export/csv.ts', 240,
      'Wrote 40 lines to src/export/csv.ts', { outKind: 'diff', patch: PATCH_CSV });
    const b = tool('t_b_' + turn.id, 'Bash', 'npm test -- export', 'npm test -- export', 8600,
      '> vitest run test/export\n\n RUN  v2.1.9 /home/xu/work/export-kit\n\n ✓ test/export/csv.test.ts (14 tests) 1.8s\n ✓ test/export/json.test.ts (9 tests) 0.8s\n\n Test Files  2 passed (2)\n      Tests  23 passed (23)\n   Duration  8.60s\n', { dark: true });
    turn.events.push(w, b, { kind: 'text', id: 'tx_fin_' + turn.id, text: '已写入修复并通过 test/export：23 条全部通过。', stamp: nowStamp() });
    turn.events.push({
      kind: 'files', id: 'fl_fin_' + turn.id,
      files: [{ path: 'src/export/csv.ts', add: 31, del: 9, stat: 'modified', patch: PATCH_CSV }],
    });
    turn.usage = usage(15400, 1600, 9200, 12000, 0.071);
    turn.a = '已写入修复并通过 test/export：23 条全部通过。';
    turn.status = 'done';
    turn.endedAt = nowStamp();
    syncSessionStatus(session);
    render();
    toast('本轮完成 · 23 条测试通过', 'ok');
  }, 1500);
}

function stopTurn() {
  const cur = current();
  if (!cur || cur.turn.isPending) return;
  cur.turn.status = 'stopped';
  cur.turn.endedAt = nowStamp();
  cur.turn.events.push({ kind: 'turnError', id: 'te_stop', text: '用户停止了本轮；已产生的工具输出保留，画布不补写未发生的事件。' });
  syncSessionStatus(cur.session);
  state.filmIndex = null;
  render();
  toast('已停止本轮（原型模拟）', 'warn');
}

function recheckLock() {
  const cur = current();
  if (!cur) return;
  cur.turn.locked = false;
  cur.turn.title = cur.turn.title.replace('（只读快照）', '');
  cur.session.status = 'done';
  state.panelOpen = true;
  render();
  toast('已取得写锁 · 可重新发送（原型模拟）', 'ok');
}

function editQuestion() {
  const turn = currentTurn();
  if (!turn) return;
  if (turn.locked) {
    toast('该轮次处于只读快照，先重新检查并接管', 'warn');
    return;
  }
  openModal('<h3>编辑问题 = 重做</h3>'
    + '<p>已发送轮次是只读投影，不能原地修改。编辑会创建一个<strong>重做</strong>轮次：</p>'
    + '<ul class="modal-list"><li>fork 当前 agent 会话，复制该轮之前的上下文</li>'
    + '<li>对该轮产生的文件变更执行 <span class="kbd">previewRewind</span>，确认后回退</li>'
    + '<li>原轮次及其后的轮次保留为历史，不删除、不改写</li>'
    + '<li>分支与重做是两个入口：分支不改变文件，重做强制回退</li></ul>'
    + '<div class="q-strip" style="margin-bottom:12px"><span class="chip is-accent">Q</span>'
    + '<span class="q-text" style="white-space:normal">' + esc(turn.q) + '</span></div>'
    + '<div class="modal-btns"><button class="btn" data-action="close-modal">取消</button>'
    + '<button class="btn is-primary" data-action="confirm-redo">创建重做轮次</button></div>');
}

function turnMenu() {
  const turn = currentTurn();
  if (!turn) return;
  openModal('<h3>轮次操作</h3>'
    + '<p>轮次是会话历史的投影；下面的操作都不编辑历史本身。</p>'
    + '<div class="modal-btns" style="justify-content:flex-start;flex-wrap:wrap">'
    + '<button class="btn" data-action="open-session">↗ 在会话中打开</button>'
    + '<button class="btn" data-action="branch-turn">⑂ 从本轮分支</button>'
    + '<button class="btn" data-action="edit-question">✎ 编辑问题（重做）</button>'
    + '<button class="btn" data-action="open-raw">⟨⟩ 原始事件</button>'
    + '</div>'
    + '<div class="modal-btns" style="margin-top:12px"><button class="btn" data-action="close-modal">关闭</button></div>');
}

function branchModal() {
  const turn = currentTurn();
  if (!turn) return;
  openModal('<h3>从本轮分支</h3>'
    + '<p>分支创建一个新的 agent 会话，从本轮之后继续；<strong>文件不变</strong>，原会话与画布布局不变。</p>'
    + '<ul class="modal-list"><li>新会话是一个新的 frame（画布分区）</li>'
    + '<li>连接边为实线（分支），不是引用虚线</li>'
    + '<li>两个会话共享 cwd；写冲突由 host 的共享目录检查提示</li></ul>'
    + '<div class="modal-btns"><button class="btn" data-action="close-modal">取消</button>'
    + '<button class="btn is-primary" data-action="confirm-branch">创建分支会话</button></div>');
}

function rawModal() {
  const turn = currentTurn();
  if (!turn) return;
  const events = turn.events.map((e) => {
    if (e.kind === 'tool') return { kind: 'tool', id: e.id, name: e.name, target: e.target, status: e.status, ms: e.ms };
    if (e.kind === 'text') return { kind: 'text', id: e.id, chars: e.text.length, streaming: !!e.streaming };
    if (e.kind === 'approval') return { kind: 'approval', id: e.id, tool: e.tool, status: e.status, outcome: e.outcome };
    if (e.kind === 'files') return { kind: 'files', files: e.files.map((f) => f.path) };
    return { kind: e.kind, id: e.id };
  });
  openModal('<h3>原始事件</h3><p>面板渲染自 host 投影的轮次记录，不读画布副本。</p>'
    + '<pre style="margin:0 0 12px;padding:9px;background:#f7f3ea;border:1px solid var(--line);border-radius:7px;font-family:var(--mono);font-size:10px;line-height:1.55;max-height:260px;overflow:auto">'
    + esc(JSON.stringify({ turnId: turn.turnId, events }, null, 2)) + '</pre>'
    + '<div class="modal-btns"><button class="btn" data-action="close-modal">关闭</button></div>');
}

function copyTurn() {
  const turn = currentTurn();
  if (!turn) return;
  const lines = ['第 ' + turn.index + ' 轮 · ' + turn.title, '', 'Q: ' + turn.q, '', 'A: ' + answerAll(turn), ''];
  toolsOf(turn).forEach((t) => lines.push('[' + t.name + '] ' + t.target + ' (' + fmtMs(t.ms) + ')'));
  const ok = copyText(lines.join('\n'));
  toast(ok ? '已复制轮次摘要' : '复制失败（浏览器限制）', ok ? 'ok' : 'warn');
}

function copyTool(id) {
  const t = findTool(id);
  if (!t) return;
  const body = t.outKind === 'diff' ? (t.patch || []).map((l) => l.s).join('\n') : t.output;
  const ok = copyText(t.args + '\n\n' + body);
  toast(ok ? '已复制工具输出' : '复制失败（浏览器限制）', ok ? 'ok' : 'warn');
}

function runSearch(input) {
  const id = input.dataset.search;
  const box = document.querySelector('[data-out="' + id + '"]');
  const match = document.querySelector('[data-match="' + id + '"]');
  if (!box || !match) return;
  const q = input.value.trim().toLowerCase();
  let n = 0;
  box.querySelectorAll('.out-line').forEach((line) => {
    const hit = !!q && line.textContent.toLowerCase().includes(q);
    line.classList.toggle('is-hit', hit);
    if (hit) n++;
  });
  match.textContent = q ? n + ' 行' : '';
}

function cycleVariant(delta) {
  const i = VARIANTS.findIndex((v) => v.key === state.variant);
  const next = VARIANTS[(i + delta + VARIANTS.length) % VARIANTS.length];
  state.variant = next.key;
  state.filmIndex = null;
  persist();
  render();
}

function setScenario(key) {
  if (!SCENARIOS.some((s) => s.key === key)) return;
  state.scenario = key;
  data = buildData(key);
  resetTransient();
  if (!findTurn(state.selected)) state.selected = 's2-3';
  persist();
  render();
  toast('场景：' + (SCENARIOS.find((s) => s.key === key) || {}).label);
}

function setZoom(zoom) {
  state.zoom = zoom === 'map' ? 'map' : 'work';
  persist();
  render();
}

function resetAll() {
  resetTransient();
  state.variant = 'A';
  state.scenario = 'complete';
  state.zoom = 'work';
  state.selected = 's2-3';
  state.panelOpen = true;
  state.jump = null;
  data = buildData('complete');
  persist();
  render();
  toast('已恢复到初始演示状态');
}

function filmNav(delta) {
  const turn = currentTurn();
  if (!turn) return;
  const steps = buildSteps(turn);
  let i = state.filmIndex == null ? defaultStep(steps, turn) : state.filmIndex;
  i = Math.max(0, Math.min(steps.length - 1, i + delta));
  state.filmIndex = i;
  state.follow = false;
  render();
}

function openSession(sessionId) {
  const cur = current();
  const id = sessionId || (cur ? cur.session.id : null);
  if (!id) return;
  state.jump = id;
  persist();
  render();
  const row = document.querySelector('.side-row.is-jump');
  if (row) row.scrollIntoView({ block: 'nearest' });
  const hit = data.sessions.find((s) => s.id === id);
  toast('已在侧栏定位：' + (hit ? hit.title : id) + '（原型模拟）');
}

function locateApproval(nodeId) {
  state.selected = nodeId;
  state.zoom = 'work';
  state.panelOpen = true;
  state.filmIndex = null;
  persist();
  render();
  const node = document.querySelector('.node[data-node="' + nodeId + '"]');
  if (node) node.scrollIntoView({ block: 'nearest' });
  toast('已定位到等待审批的轮次', 'warn');
}

function runAction(action, el) {
  switch (action) {
    case 'close-panel':
      state.panelOpen = false;
      persist();
      render();
      break;
    case 'open-detail':
      state.panelOpen = true;
      state.zoom = 'work';
      persist();
      render();
      break;
    case 'open-session':
      openSession(el.dataset.session);
      break;
    case 'locate-approval':
      locateApproval(el.dataset.node);
      break;
    case 'open-menu':
      turnMenu();
      break;
    case 'copy-turn':
      copyTurn();
      break;
    case 'copy-tool':
      copyTool(el.dataset.toolId);
      break;
    case 'stop-turn':
      stopTurn();
      break;
    case 'recheck-lock':
      recheckLock();
      break;
    case 'edit-question':
      editQuestion();
      break;
    case 'branch-turn':
      closeModal();
      branchModal();
      break;
    case 'confirm-redo':
      closeModal();
      toast('已创建重做轮次：fork + 文件回退（原型不写入数据）', 'ok');
      break;
    case 'confirm-branch':
      closeModal();
      toast('已创建分支会话：新 frame + 实线边（原型不写入数据）', 'ok');
      break;
    case 'open-raw':
      closeModal();
      rawModal();
      break;
    case 'close-modal':
      closeModal();
      break;
    case 'approve':
      approve(el.dataset.approval, el.dataset.outcome);
      break;
    case 'toggle-thinking': {
      const id = el.dataset.id;
      if (state.expandedThinking.has(id)) state.expandedThinking.delete(id);
      else state.expandedThinking.add(id);
      render();
      break;
    }
    case 'toggle-tool': {
      const id = el.dataset.tool;
      if (state.expandedTools.has(id)) state.expandedTools.delete(id);
      else state.expandedTools.add(id);
      render();
      break;
    }
    case 'toggle-group': {
      const name = el.dataset.group;
      if (state.expandedGroups.has(name)) state.expandedGroups.delete(name);
      else state.expandedGroups.add(name);
      render();
      break;
    }
    case 'toggle-call': {
      const id = el.dataset.tool;
      if (state.expandedCalls.has(id)) state.expandedCalls.delete(id);
      else state.expandedCalls.add(id);
      render();
      break;
    }
    case 'toggle-file': {
      const path = el.dataset.path;
      if (state.expandedFiles.has(path)) state.expandedFiles.delete(path);
      else state.expandedFiles.add(path);
      render();
      break;
    }
    case 'set-tool-filter':
      state.toolFilter = el.dataset.filter;
      render();
      break;
    case 'select-film':
      state.filmIndex = Number(el.dataset.index);
      state.follow = false;
      render();
      break;
    case 'film-prev':
      filmNav(-1);
      break;
    case 'film-next':
      filmNav(1);
      break;
    case 'prev-variant':
      cycleVariant(-1);
      break;
    case 'next-variant':
      cycleVariant(1);
      break;
    case 'set-scenario':
      setScenario(el.dataset.scenario);
      break;
    case 'set-zoom':
      setZoom(el.dataset.zoom);
      break;
    case 'reset':
      resetAll();
      break;
    default:
      break;
  }
}

document.addEventListener('click', (e) => {
  if (e.target.id === 'modal') {
    closeModal();
    return;
  }
  const actionEl = e.target.closest('[data-action]');
  if (actionEl) {
    runAction(actionEl.dataset.action, actionEl, e);
    return;
  }
  const node = e.target.closest('.node[data-node]');
  if (node) selectNode(node.dataset.node);
});

document.addEventListener('input', (e) => {
  if (e.target.matches('[data-search]')) runSearch(e.target);
});

document.addEventListener('change', (e) => {
  if (e.target.matches('[data-action="toggle-follow"]')) {
    state.follow = e.target.checked;
    render();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeModal(); return; }
  const t = e.target;
  if (t && typeof t.matches === 'function' && t.matches('input, textarea, select')) return;
  if (e.key === 'ArrowLeft') { cycleVariant(-1); }
  if (e.key === 'ArrowRight') { cycleVariant(1); }
});

window.addEventListener('resize', () => {
  drawEdges();
  renderSummary();
});

render();
requestAnimationFrame(drawEdges);
