/* PROTOTYPE, throwaway. Ticket #11 — the detail panel and its three variants. */

function renderPanel() {
  const panel = byId('#detailPanel');
  const turn = currentTurn();
  if (!turn || turn.isPending || !state.panelOpen || state.zoom === 'map') {
    panel.hidden = true;
    byId('#stage').classList.remove('has-panel');
    return;
  }
  panel.hidden = false;
  byId('#stage').classList.add('has-panel');
  const wrap = state.variant === 'B' ? ' dossier' : state.variant === 'A' ? ' stream' : ' filmstrip';
  panel.innerHTML = panelHeader(turn) + panelNote(turn)
    + '<div class="panel-body' + wrap + '">' + bodyFor(turn) + '</div>'
    + panelFoot(turn);
}

function panelHeader(turn) {
  const st = statusOf(turn);
  const session = findTurn(turn.id).session;
  return '<div class="panel-head">'
    + '<div class="panel-kicker">' + esc(session.title) + '<span class="sep">·</span><span>第 ' + turn.index + ' 轮</span>'
    + '<span class="p-status"><span class="status-dot ' + st.dot + '"></span>' + st.label + '</span></div>'
    + '<div class="panel-title">' + esc(turn.title) + '</div>'
    + '<div class="panel-actions">' + panelActions(turn) + '<span class="spacer"></span>'
    + '<button class="panel-close" data-action="close-panel" title="关闭">×</button></div>'
    + '</div>';
}

function panelActions(turn) {
  if (turn.locked) {
    return '<button class="act is-primary" data-action="recheck-lock">重新检查并接管</button>'
      + '<button class="act" data-action="open-session">↗ 在会话中打开</button>';
  }
  let out = '';
  if (turn.status === 'running' || turn.status === 'waiting') {
    out += '<button class="act is-stop" data-action="stop-turn">■ 停止本轮</button>';
  }
  out += '<button class="act" data-action="open-session">↗ 在会话中打开</button>';
  out += '<button class="act" data-action="copy-turn">⧉ 复制</button>';
  out += '<button class="act" data-action="open-menu">⋯</button>';
  return out;
}

function panelNote(turn) {
  if (turn.locked) {
    return '<div class="panel-note is-lock"><span class="lock-glyph">🔒</span><span><b>只读快照。</b>源会话仍被其他 writer 占用 / 无法确认空闲，已锁定于 12:20。外部 CLI 可能同时写入；解锁是显式动作。'
      + '<button data-action="recheck-lock">重新检查</button></span></div>';
  }
  if (pendingApproval(turn)) {
    return '<div class="panel-note is-warn"><span class="lock-glyph">⚠</span><span><b>本轮已暂停，等待审批。</b>审批结果会写入轮次记录（approval-resolved），不是画布本地状态。</span></div>';
  }
  return '<div class="panel-note"><span class="lock-glyph">◇</span><span><b>只读投影。</b>已发送轮次不可原地编辑；编辑问题 = 重做（fork + 文件回退）。分支不改变文件。</span></div>';
}

function panelFoot(turn) {
  const mode = turn.locked ? 'locked snapshot' : (turn.status === 'running' ? 'live events' : 'host snapshot');
  return '<div class="panel-foot"><span>' + mode + '</span>'
    + '<span class="foot-mono">' + esc(turn.turnId) + '</span><span class="spacer"></span>'
    + '<span>cursor evt_0x' + turn.index + 'a</span></div>';
}

function bodyFor(turn) {
  if (state.variant === 'B') return bodyDossier(turn);
  if (state.variant === 'C') return bodyFilmstrip(turn);
  return bodyTranscript(turn);
}

/* ---------- shared atoms ---------- */

function errBox(text) {
  return '<div class="err-box"><div class="err-title">⚠ 错误</div><pre>' + esc(text) + '</pre></div>';
}

function questionEvent(turn) {
  return '<div class="ev ev-user"><div class="ev-mark">Q</div>'
    + '<div class="ev-label">问题 <span class="stamp">' + esc(turn.startedAt) + '</span>'
    + (turn.locked ? '' : '<button class="ev-caret" data-action="edit-question">✎ 编辑</button>') + '</div>'
    + '<div class="bubble is-user">' + md(turn.q) + '</div></div>';
}

function thinkingEvent(ev) {
  const open = state.expandedThinking.has(ev.id);
  return '<div class="ev ev-thinking"><div class="ev-mark">T</div>'
    + '<div class="ev-label">思考 ' + (ev.partial ? '· 进行中' : '')
    + '<button class="thinking-toggle" data-action="toggle-thinking" data-id="' + ev.id + '">' + (open ? '▾ 收起' : '▸ 展开') + '</button>'
    + '<span class="stamp">' + fmtTok(ev.tokens) + ' tok · ' + fmtMs(ev.ms) + '</span></div>'
    + (open ? '<div class="thinking-body">' + esc(ev.text) + '</div>' : '') + '</div>';
}

function mdLive(text) {
  return md(text).replace(/<\/p>$/, '<span class="stream-caret"></span></p>');
}

function textEvent(ev) {
  return '<div class="ev ev-text"><div class="ev-mark">A</div>'
    + '<div class="ev-label">助手 <span class="stamp">' + esc(ev.stamp) + '</span></div>'
    + '<div class="bubble is-answer">' + (ev.streaming ? mdLive(ev.text) : md(ev.text)) + '</div></div>';
}

function toolBox(t, forceOpen) {
  const open = forceOpen || state.expandedTools.has(t.id);
  let st;
  if (t.status === 'running') st = '<span class="chip is-accent">运行中</span>';
  else if (t.status === 'error') st = '<span class="chip is-red">失败</span>';
  else st = '<span class="chip is-green">完成</span>';
  return '<div class="tool">'
    + '<div class="tool-head" ' + (forceOpen ? '' : 'data-action="toggle-tool" data-tool="' + t.id + '"') + '>'
    + '<span class="tool-glyph">' + toolGlyph(t.name) + '</span>'
    + '<span class="tool-name">' + esc(t.name) + '</span>'
    + '<span class="tool-target">' + esc(t.target) + '</span>'
    + '<span class="tool-right">' + st + '<span class="tool-dur">' + fmtMs(t.ms) + '</span>'
    + (forceOpen ? '' : '<span class="tool-caret">' + (open ? '▾' : '▸') + '</span>') + '</span></div>'
    + (open ? toolBody(t) : '') + '</div>';
}

function toolBody(t) {
  const searchable = t.outKind === 'text' && String(t.output).length > 600;
  let body;
  if (t.outKind === 'error') body = errBox(t.output);
  else if (t.outKind === 'diff') body = diffBlock(t.patch || []);
  else body = outputBlock(t);
  return '<div class="tool-body">'
    + '<div class="tool-args">' + esc(t.args) + '</div>'
    + '<div class="tool-io-head"><span>' + (t.outKind === 'diff' ? 'diff' : '输出') + '</span>'
    + (searchable
      ? '<span class="spacer"></span><input data-search="' + t.id + '" placeholder="在输出中搜索…"><span data-match="' + t.id + '"></span>'
      : '')
    + '<span class="spacer"></span>'
    + '<button class="mini-btn" data-action="copy-tool" data-tool-id="' + t.id + '">复制</button></div>'
    + body
    + (t.status === 'running' ? '<div class="out-note">本轮仍在运行 · 输出按事件流追加</div>' : '')
    + '</div>';
}

function outputBlock(t) {
  const lines = String(t.output).split('\n');
  const tall = lines.length > 40 ? ' is-tall' : '';
  const dark = t.dark ? ' is-dark' : '';
  return '<div class="out' + dark + tall + '" data-out="' + t.id + '">'
    + lines.map((l) => '<span class="out-line">' + (esc(l) || '&nbsp;') + '</span>').join('')
    + (t.status === 'running' ? '<span class="out-line">▌</span>' : '')
    + '</div>';
}

function diffBlock(patch) {
  return '<div class="diff">' + patch.map((l) =>
    '<span class="diff-line ' + l.t + '">' + (esc(l.s) || '&nbsp;') + '</span>'
  ).join('') + '</div>';
}

function approvalCard(a) {
  if (a.status === 'pending') {
    return '<div class="approval is-pending" data-approval-anchor>'
      + '<div class="approval-top">⚠ 等待审批<span class="spacer"></span><span class="chip is-mono">' + esc(a.tool) + '</span></div>'
      + '<div class="approval-args">' + esc(a.args) + '</div>'
      + '<div class="approval-reason">' + esc(a.reason) + '</div>'
      + '<div class="approval-btns">'
      + '<button class="btn is-primary" data-action="approve" data-approval="' + a.id + '" data-outcome="allowed-once">允许一次</button>'
      + '<button class="btn" data-action="approve" data-approval="' + a.id + '" data-outcome="allowed-session">本会话允许</button>'
      + '<button class="btn is-danger" data-action="approve" data-approval="' + a.id + '" data-outcome="rejected">拒绝</button>'
      + '</div></div>';
  }
  const rejected = a.outcome === 'rejected';
  return '<div class="approval"><div class="approval-top">' + (rejected ? '✕ 已拒绝' : '✓ 已允许')
    + '<span class="chip is-mono">' + esc(a.tool) + ' ' + esc(a.target) + '</span>'
    + '<span class="spacer"></span><span class="faint" style="font-weight:400">' + esc(a.decidedAt || '') + '</span></div>'
    + '<div class="approval-reason">' + esc(outcomeLabel(a.outcome)) + (rejected ? ' · 本轮不会写入该文件' : '') + '</div></div>';
}

function outcomeLabel(o) {
  return { 'allowed-once': '允许一次', 'allowed-session': '本会话允许', rejected: '拒绝' }[o] || o;
}

function fileRows(files) {
  return files.map((f) => {
    const open = state.expandedFiles.has(f.path);
    return '<div><div class="file-row" data-action="toggle-file" data-path="' + esc(f.path) + '">'
      + '<span class="file-badge">' + (f.stat === 'added' ? 'A' : 'M') + '</span>'
      + '<span class="file-path">' + esc(f.path) + '</span>'
      + '<span class="file-stat"><span class="add">+' + f.add + '</span> <span class="del">−' + f.del + '</span></span>'
      + '<span class="tool-caret">' + (open ? '▾' : '▸') + '</span></div>'
      + (open ? diffBlock(f.patch || []) : '') + '</div>';
  }).join('');
}

function usageGrid(turn) {
  const u = turn.usage;
  const cells = [
    ['输入', fmtTok(u.input) + ' <small>tok</small>'],
    ['输出', fmtTok(u.output) + ' <small>tok</small>'],
    ['缓存读取', fmtTok(u.cache) + ' <small>tok</small>'],
    ['用时', fmtMs(u.durationMs)],
    ['成本', fmtCost(u.cost)],
    ['上下文', fmtTok(u.input + u.cache) + ' <small>tok</small>'],
  ];
  return '<div class="usage-grid">' + cells.map(([k, v]) =>
    '<div class="usage-cell"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>'
  ).join('') + '</div>';
}

function metaRows(turn) {
  const st = statusOf(turn);
  return '<div class="card meta-rows">'
    + '<div><span>状态</span><b>' + st.label + '</b></div>'
    + '<div><span>模型</span><b class="mono">' + esc(turn.model) + '</b></div>'
    + '<div><span>权限模式</span><b class="mono">' + esc(turn.permissionMode) + '</b></div>'
    + '<div><span>开始 / 结束</span><b class="mono">' + esc(turn.startedAt) + (turn.endedAt ? ' → ' + esc(turn.endedAt) : ' → 进行中') + '</b></div>'
    + '<div><span>session / turn</span><b class="mono">' + esc(turn.sessionId) + ' / ' + esc(turn.turnId) + '</b></div>'
    + '</div>';
}

function planBox(plan) {
  return '<div class="plan-box"><b>本轮的运行计划</b><ol>' + plan.map((p) =>
    '<li>' + (p.state === 'done' ? '✓ ' : p.state === 'doing' ? '▸ ' : '') + esc(p.text) + '</li>'
  ).join('') + '</ol></div>';
}

function rawSection(turn) {
  const preview = turn.events.map((e) => {
    if (e.kind === 'tool') return { type: 'tool', name: e.name, target: e.target, status: e.status, ms: e.ms };
    if (e.kind === 'text') return { type: 'text', chars: e.text.length, streaming: !!e.streaming };
    if (e.kind === 'approval') return { type: 'approval', tool: e.tool, status: e.status, outcome: e.outcome };
    if (e.kind === 'files') return { type: 'files', count: e.files.length };
    return { type: e.kind };
  });
  return '<details class="raw"><summary>原始事件 · ' + turn.events.length + '</summary><pre>'
    + esc(JSON.stringify(preview, null, 2)) + '</pre></details>';
}

/* ---------- variant A · transcript ---------- */

function bodyTranscript(turn) {
  let out = questionEvent(turn);
  if (turn.plan) {
    out += '<div class="ev ev-plan"><div class="ev-mark">≡</div><div class="ev-label">计划</div>' + planBox(turn.plan) + '</div>';
  }
  turn.events.forEach((ev) => {
    if (ev.kind === 'thinking') out += thinkingEvent(ev);
    else if (ev.kind === 'text') out += textEvent(ev);
    else if (ev.kind === 'tool') out += '<div class="ev ev-tool"><div class="ev-mark">' + toolGlyph(ev.name) + '</div>' + toolBox(ev) + '</div>';
    else if (ev.kind === 'approval') out += '<div class="ev ev-approval"><div class="ev-mark">!</div><div class="ev-label">审批 <span class="stamp">' + esc(ev.decidedAt || '') + '</span></div>' + approvalCard(ev) + '</div>';
    else if (ev.kind === 'turnError') out += '<div class="ev ev-error"><div class="ev-mark">!</div><div class="ev-label">错误</div>' + errBox(ev.text) + '</div>';
    else if (ev.kind === 'files') out += '<div class="ev ev-files"><div class="ev-mark">±</div><div class="ev-label">文件变更 <span class="stamp">' + ev.files.length + ' 个文件</span></div><div class="card">' + fileRows(ev.files) + '</div></div>';
  });
  out += '<div class="section" style="margin-top:16px"><div class="section-head">本轮用量</div>' + usageGrid(turn) + '</div>';
  return out;
}

/* ---------- variant B · dossier ---------- */

function bodyDossier(turn) {
  const out = [];
  if (turn.status === 'running') out.push(liveLine(turn));
  out.push(answerCard(turn));
  if (turn.plan || approvalsOf(turn).length) out.push(approvalsSection(turn));
  out.push(toolsSection(turn));
  if (filesOf(turn).length) out.push(filesSection(turn));
  out.push('<section class="section"><div class="section-head">用量与元数据</div>' + usageGrid(turn) + metaRows(turn) + '</section>');
  out.push(rawSection(turn));
  return out.join('');
}

function liveLine(turn) {
  if (turn.status === 'waiting') {
    return '<div class="live-line" style="color:#7c4a10;background:#fdf8ec;border-color:#eedcb9">⚠ 本轮已暂停 · 等待审批后继续</div>';
  }
  const running = toolsOf(turn).find((t) => t.status === 'running');
  return '<div class="live-line"><span class="spin"></span>'
    + (running ? '正在运行 ' + esc(running.name) + ' · ' + esc(running.target) : '模型正在生成回答')
    + '<span class="spacer" style="flex:1"></span><span class="faint">' + fmtMs(turn.usage.durationMs) + '</span></div>';
}

function answerCard(turn) {
  const qStrip = '<div class="q-strip" style="margin-bottom:8px"><span class="chip is-accent">Q</span>'
    + '<span class="q-text" title="' + esc(turn.q) + '">' + esc(turn.q) + '</span>'
    + (turn.locked ? '' : '<button class="mini-btn" data-action="edit-question">编辑…</button>') + '</div>';
  let content;
  if (turn.status === 'waiting') {
    content = '<div class="faint" style="font-size:11px;padding:2px 0">本轮已暂停，等待审批后继续；尚未产生最终回答。</div>';
  } else if (turn.status === 'running') {
    const live = lastText(turn);
    content = live
      ? '<div class="bubble is-answer">' + mdLive(live.text) + '</div>'
      : '<div class="faint" style="font-size:11px">模型正在生成…</div>';
  } else {
    content = '<div class="bubble is-answer">' + md(answerAll(turn)) + '</div>';
    if (turn.status === 'error') {
      const err = turn.events.find((e) => e.kind === 'turnError');
      if (err) content += '<div style="margin-top:7px">' + errBox(err.text) + '</div>';
    }
  }
  return '<section class="section"><div class="card answer-card">'
    + '<div class="answer-head"><span class="label">回答</span><span class="chip">' + (turn.locked ? '只读快照' : '只读投影') + '</span>'
    + '<span class="spacer"></span><span class="faint" style="font-size:9.5px">' + esc(turn.endedAt || '进行中') + '</span></div>'
    + qStrip + content + '</div></section>';
}

function approvalsSection(turn) {
  return '<section class="section"><div class="section-head">计划与审批</div>'
    + (turn.plan ? planBox(turn.plan) : '')
    + approvalsOf(turn).map((a) => '<div style="margin-top:6px">' + approvalCard(a) + '</div>').join('')
    + '</section>';
}

function toolsSection(turn) {
  const tools = toolsOf(turn);
  const filtered = tools.filter((t) =>
    state.toolFilter === 'all' || (state.toolFilter === 'write' && t.write) || (state.toolFilter === 'error' && t.status === 'error')
  );
  const total = filtered.reduce((a, t) => a + t.ms, 0);
  const groups = {};
  filtered.forEach((t) => { (groups[t.name] = groups[t.name] || []).push(t); });
  const seg = '<span class="seg">'
    + [['all', '全部'], ['write', '写操作'], ['error', '失败']].map(([k, l]) =>
      '<button class="' + (state.toolFilter === k ? 'is-on' : '') + '" data-action="set-tool-filter" data-filter="' + k + '">' + l + '</button>'
    ).join('') + '</span>';
  const body = Object.entries(groups).map(([name, list]) => groupHtml(name, list)).join('')
    || '<div class="faint" style="padding:8px 2px;font-size:10.5px">没有匹配的工具调用。</div>';
  return '<section class="section"><div class="section-head">工具活动 <span class="count">' + filtered.length + ' 次 · ' + fmtMs(total) + '</span>'
    + '<span class="spacer"></span>' + seg + '</div><div class="card" style="padding:7px 8px">' + body + '</div></section>';
}

function groupHtml(name, list) {
  const open = state.expandedGroups.has(name);
  const errs = list.filter((t) => t.status === 'error').length;
  const running = list.some((t) => t.status === 'running');
  return '<div class="group"><div class="group-head" data-action="toggle-group" data-group="' + esc(name) + '">'
    + '<span class="tool-glyph">' + toolGlyph(name) + '</span><span class="group-name">' + esc(name) + '</span>'
    + '<span class="group-meta">' + list.length + ' 次' + (errs ? ' · ' + errs + ' 失败' : '') + (running ? ' · 运行中' : '') + '</span>'
    + '<span class="spacer"></span><span class="tool-dur">' + fmtMs(list.reduce((a, t) => a + t.ms, 0)) + '</span>'
    + '<span class="tool-caret">' + (open ? '▾' : '▸') + '</span></div>'
    + (open ? '<div class="group-calls">' + list.map(callRow).join('') + '</div>' : '') + '</div>';
}

function callRow(t) {
  const open = state.expandedCalls.has(t.id);
  const dot = t.status === 'running' ? 'dot-run' : t.status === 'error' ? 'dot-wait' : 'dot-idle';
  return '<div><div class="call-row" data-action="toggle-call" data-tool="' + t.id + '">'
    + '<span class="status-dot ' + dot + '"></span><span class="call-target">' + esc(t.target) + '</span>'
    + '<span class="call-dur">' + fmtMs(t.ms) + '</span><span class="tool-caret">' + (open ? '▾' : '▸') + '</span></div>'
    + (open ? '<div class="call-detail">' + toolBody(t) + '</div>' : '') + '</div>';
}

function filesSection(turn) {
  const files = filesOf(turn);
  const add = files.reduce((a, f) => a + f.add, 0);
  const del = files.reduce((a, f) => a + f.del, 0);
  return '<section class="section"><div class="section-head">文件变更 <span class="count">' + files.length + ' 个 · +' + add + ' −' + del + '</span></div>'
    + '<div class="card">' + fileRows(files) + '</div></section>';
}

/* ---------- variant C · filmstrip ---------- */

function buildSteps(turn) {
  const steps = [{ key: 'q', kind: 'question', glyph: 'Q', name: '问题', sub: turn.startedAt }];
  let textN = 0;
  turn.events.forEach((ev) => {
    if (ev.kind === 'thinking') steps.push({ key: 'th', kind: 'thinking', glyph: 'T', name: '思考', sub: fmtTok(ev.tokens) + ' tok', ev });
    else if (ev.kind === 'text') {
      textN++;
      steps.push({ key: ev.id, kind: 'text', glyph: 'A', name: '回答' + (textN > 1 ? ' ' + textN : ''), sub: ev.streaming ? '生成中' : (ev.stamp || ''), ev, status: ev.streaming ? 'running' : 'ok' });
    } else if (ev.kind === 'tool') {
      steps.push({ key: ev.id, kind: 'tool', glyph: toolGlyph(ev.name), name: ev.name, sub: ev.target, ev, status: ev.status });
    } else if (ev.kind === 'approval') {
      steps.push({ key: ev.id, kind: 'approval', glyph: '!', name: '审批', sub: ev.status === 'pending' ? '等待处理' : ev.tool, ev, status: ev.status === 'pending' ? 'waiting' : 'ok' });
    } else if (ev.kind === 'turnError') {
      steps.push({ key: ev.id, kind: 'turnError', glyph: '!', name: '错误', sub: '本轮失败', ev, status: 'error' });
    } else if (ev.kind === 'files') {
      steps.push({ key: ev.id, kind: 'files', glyph: '±', name: '文件变更', sub: ev.files.length + ' 个文件', ev });
    }
  });
  steps.push({ key: 'usage', kind: 'usage', glyph: 'Σ', name: '用量', sub: fmtCost(turn.usage.cost) });
  return steps;
}

function defaultStep(steps, turn) {
  if (turn.status === 'running') {
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (s.ev && (s.ev.status === 'running' || s.ev.streaming)) return i;
    }
    return Math.max(0, steps.length - 2);
  }
  const pending = steps.findIndex((s) => s.kind === 'approval' && s.ev.status === 'pending');
  if (pending >= 0) return pending;
  const texts = steps.map((s, i) => ({ s, i })).filter((x) => x.s.kind === 'text');
  if (texts.length) return texts[texts.length - 1].i;
  return 0;
}

function scrollFilmIntoView() {
  const film = document.querySelector('.film');
  const on = film && film.querySelector('.film-item.is-on');
  if (!film || !on) return;
  const fr = film.getBoundingClientRect();
  const nr = on.getBoundingClientRect();
  if (nr.left < fr.left || nr.right > fr.right) {
    film.scrollLeft += (nr.left - fr.left) - (fr.width - nr.width) / 2;
  }
}

function bodyFilmstrip(turn) {
  const steps = buildSteps(turn);
  let idx = state.filmIndex;
  if (idx == null || idx < 0 || idx >= steps.length) idx = defaultStep(steps, turn);
  if (turn.status === 'running' && state.follow) idx = defaultStep(steps, turn);
  state.filmIndex = idx;
  const sel = steps[idx];
  const items = steps.map((s, i) => filmItem(s, i, idx, steps.length)).join('');
  return '<div class="film">' + items + '</div>'
    + '<div class="film-nav"><span class="film-idx">' + (idx + 1) + ' / ' + steps.length + '</span><span>·</span>'
    + '<span>' + esc(sel.name) + (sel.ev && sel.ev.name ? ' ' + esc(sel.ev.name) : '') + '</span><span class="spacer"></span>'
    + '<button class="mini-btn" data-action="film-prev">‹ 上一个</button>'
    + '<button class="mini-btn" data-action="film-next">下一个 ›</button></div>'
    + '<div class="film-detail">' + stepDetail(sel, turn) + '</div>'
    + (turn.status === 'running'
      ? '<label class="film-follow"><input type="checkbox" data-action="toggle-follow" ' + (state.follow ? 'checked' : '') + '> 跟随运行中的最新步骤</label>'
      : '');
}

function filmItem(s, i, idx, total) {
  const on = i === idx;
  let cls = '';
  if (s.kind === 'approval' && s.ev.status === 'pending') cls = 'is-approval';
  else if (s.status === 'error') cls = 'is-error';
  else if (s.status === 'ok' || s.kind === 'tool' || s.kind === 'files' || s.kind === 'usage') cls = 'is-done';
  const live = (s.ev && s.ev.status === 'running') || (s.ev && s.ev.streaming);
  return '<button class="film-item ' + (on ? 'is-on ' : '') + cls + '" data-action="select-film" data-index="' + i + '">'
    + '<div class="fi-oldx">' + (i + 1) + '/' + total + '</div>'
    + '<div class="fi-glyph">' + s.glyph + '</div>'
    + '<div class="fi-name">' + esc(s.name) + '</div>'
    + '<div class="fi-sub">' + esc(s.sub) + '</div>'
    + (live ? '<span class="fi-live"></span>' : '') + '</button>';
}

function stepDetail(sel, turn) {
  if (sel.kind === 'question') {
    return '<div class="bubble is-user">' + md(turn.q) + '</div>'
      + (turn.locked ? '' : '<div style="margin-top:8px"><button class="mini-btn" data-action="edit-question">✎ 编辑问题（= 重做）</button></div>');
  }
  if (sel.kind === 'thinking') {
    return '<div class="ev-label">思考 <span class="stamp">' + fmtTok(sel.ev.tokens) + ' tok · ' + fmtMs(sel.ev.ms) + '</span></div>'
      + '<div class="thinking-body">' + esc(sel.ev.text) + '</div>';
  }
  if (sel.kind === 'text') {
    return '<div class="bubble is-answer">' + (sel.ev.streaming ? mdLive(sel.ev.text) : md(sel.ev.text)) + '</div>';
  }
  if (sel.kind === 'tool') return toolBox(sel.ev, true);
  if (sel.kind === 'approval') return approvalCard(sel.ev);
  if (sel.kind === 'turnError') return errBox(sel.ev.text);
  if (sel.kind === 'files') return '<div class="card">' + fileRows(sel.ev.files) + '</div>';
  return usageGrid(turn) + metaRows(turn);
}
