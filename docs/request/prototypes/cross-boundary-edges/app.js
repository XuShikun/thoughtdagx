/* PROTOTYPE, throwaway. Ticket #4, final model.

   One edge rule: solid inside a context manager, ordinary dashed across one.
   Injection is a dashed wire into a pending turn — no composer, no injection
   button, no third stroke. The session's own send commits and freezes the
   source nodes + edges. A branch derived from a session cannot be injected
   back into it; it returns through a sub-agent run, as a tool result.

   The state switcher is prototype chrome for screenshots, not a design. */

const W = 1460;
const H = 1000;

const SIDE_SESSIONS = [
  { id: 's1', title: '文献综述 · 检索策略', meta: 'Agent SDK · 32 轮 · 2 小时前', canvas: true },
  { id: 's2', title: '审计数据清洗', meta: 'Agent SDK · 14 轮 · 昨天', canvas: true },
  { id: 's3', title: '分支：替代检索策略', meta: 'Agent SDK · 8 轮 · 3 天前', canvas: true, branch: true },
  { id: 's5', title: '审计数据清洗（旧）', meta: 'Agent SDK · 已归档 · 上周', archived: true },
];

const SESSIONS = {
  s1: {
    title: '文献综述 · 检索策略', provider: 'Agent SDK', cwd: '~/research/agent-memory',
    status: 'running', statusLabel: '运行中', meta: '$0.42 · 上下文 38%', origin: '侧边栏导入',
  },
  s2: {
    title: '审计数据清洗', provider: 'Agent SDK', cwd: '~/work/audit-2026',
    status: 'idle', statusLabel: '空闲', meta: '$0.18 · 上下文 12%', origin: '新建会话',
  },
  s3: {
    title: '分支：替代检索策略', provider: 'Agent SDK', cwd: '~/research/agent-memory',
    status: 'waiting', statusLabel: '等待审批', meta: '2 轮 · $0.07', origin: '从 #2 分支',
  },
  s4: {
    title: '新建会话', provider: 'Agent SDK', cwd: '~/research/agent-memory',
    status: 'idle', statusLabel: '未开始', meta: '0 轮 · 根轮待输入', origin: '显式新建',
  },
  s5: {
    title: '审计数据清洗（旧）', provider: 'Agent SDK', cwd: '~/work/audit-2025',
    status: 'idle', statusLabel: '已归档', meta: '只读 · 12 轮', origin: '侧边栏导入',
  },
};

const TURNS = {
  t1: { no: 1, title: '比较向量检索与混合检索在长文档问答中的表现', detail: '先确定评估口径：段落级召回，还是答案级正确性？', chips: [{ text: '1.2k tok' }] },
  t2: { no: 2, title: '混合检索在段落召回上更稳', detail: 'BM25 补足专名与数字，向量负责语义漂移。建议做一次消融。', chips: [{ text: '3 次工具调用' }, { text: '8.4k tok' }] },
  t3: { no: 3, title: '消融设计：改写查询 + 两路召回', detail: '120 个问题 × 四组配置，记录召回、延迟与成本。', chips: [{ text: '5 次工具调用' }, { text: '12.1k tok' }] },
  u1: { no: 1, title: '清洗 2026 Q1 审计流水', detail: '金额统一到分，保留原始值与换算依据。', chips: [{ text: '2.0k tok' }] },
  a2: { no: 2, title: '发现 1,284 条金额精度异常', detail: '已按交易日汇率回算；异常集中在跨境报销。', chips: [{ text: '4 次工具调用' }, { text: '6.7k tok' }] },
  f1: { no: 1, title: '改用稀疏检索为主的理由', detail: '稀疏检索更省 token，但专名召回需要 BM25 兜底。', chips: [{ text: '1.4k tok' }] },
  f2: { no: 2, title: '稀疏检索在专名密集语料上更优', detail: '等待批准：是否下载完整评测集。', chips: [{ text: '等待审批', kind: 'warm' }] },
  old1: { no: 1, title: '旧版清洗脚本与口径', detail: '已结束；只保留只读记录。', chips: [{ text: '只读' }] },
};

const SOURCES = {
  conv: {
    title: '两路口径各自适合什么决策？',
    meta: '画布对话 · compiled context',
    tokens: 2.1,
    fullTokens: 3.1,
    trail: '比较向量检索与混合检索… → 混合检索在段落召回上更稳',
    answer: '口径 A 用来调检索器；口径 B 用来验收产品。别用 A 证明用户价值。',
  },
  note: {
    title: '审计口径：金额按分计',
    meta: '材料节点 · 画布笔记',
    tokens: 1.4,
    answer: '汇率取交易日中间价；原始值与换算依据都要留痕。',
  },
  doc: {
    title: '检索策略评估表.pdf',
    meta: '文档 · 评估口径与样本',
    tokens: 0.6,
    path: '/home/kun/work/audit-2026/检索策略评估表.pdf',
  },
  subagent: {
    title: '探索分支「两路口径」',
    meta: '子 agent 结果 · 工具调用',
    tokens: 2.2,
    answer: '口径 A 与 B 的适用边界已整理；三条证据来自第 2–3 轮的工具输出。',
  },
};

const TARGETS = {
  s1p: { session: 's1', no: 4, label: '文献综述 · 检索策略 · 第 4 轮', root: false },
  s2p: { session: 's2', no: 3, label: '审计数据清洗 · 第 3 轮', root: false },
  s4root: { session: 's4', no: 1, label: '新建会话 · 根轮', root: true },
};

const DEMOS = ['pending', 'sent', 'cycle', 'subagent', 'archived', 'completed'];
const params = new URLSearchParams(location.search);
let initialDemo = DEMOS.includes(params.get('state')) ? params.get('state') : 'pending';
let zoomMode = params.get('zoom') === 'map' ? 'map' : 'work';

let state;
function resetState() {
  state = {
    demo: initialDemo,
    selectedEdge: null,
    inspector: null,
    menu: false,
    sent: initialDemo === 'sent',
    subagentRun: initialDemo === 'subagent',
    cycleAttempt: initialDemo === 'cycle',
    archivedAttempt: initialDemo === 'archived',
    completedAttempt: initialDemo === 'completed',
    note: true,
    doc: true,
    conv: false,
    refDepth: 'quote',
    question: '请结合这些材料，提出下一轮要验证的假设。',
    sentQuestion: null,
    sentPayload: null,
  };
  if (state.sent) {
    state.sentQuestion = state.question;
    state.sentPayload = assembledPayload(state.question);
  }
}

/* ---------- helpers ---------- */

const $ = (sel) => document.querySelector(sel);
const world = document.getElementById('world');
const overlayRoot = document.createElement('div');
overlayRoot.id = 'overlayRoot';
document.body.appendChild(overlayRoot);

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function dot(status) { return `<span class="status-dot dot-${status}"></span>`; }
function chips(items) {
  return `<div class="chips">${items.map((c) => `<span class="chip ${c.kind || ''}">${c.text}</span>`).join('')}</div>`;
}
function fmtTok(n) { return `${n.toFixed(1).replace(/\.0$/, '')}k`; }
function toast(msg, kind = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast ${kind ? `is-${kind}` : ''}`;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4200);
}
function currentQuestion() {
  const el = document.querySelector('[data-question]');
  if (el) return el.value;
  return state.sent ? (state.sentQuestion || state.question) : state.question;
}

function isFrozenSource(k) {
  if (state.sent) {
    if (k === 'note' || k === 'doc') return true;
    if (k === 'subagent') return state.subagentRun;
    return false;
  }
  if (state.subagentRun) return k === 'conv';
  return false;
}
function isFrozenEdge(e) { return state.sent && e.kind === 'inj'; }
function isDispatchedRef(e) { return state.subagentRun && e.kind === 'ref'; }

function sourcePayload(k) {
  if (k === 'note') return `[Note: ${SOURCES.note.title}]\n${SOURCES.note.answer}`;
  if (k === 'doc') return `@${SOURCES.doc.path}`;
  if (k === 'conv') {
    const full = state.refDepth === 'full';
    return [
      `[Reference: ${SOURCES.conv.title}]`,
      `Trail (upstream questions): ${SOURCES.conv.trail}`,
      `Q: ${SOURCES.conv.title}`,
      `A: ${SOURCES.conv.answer}`,
      ...(full ? ['（全文引用：包含上游链与附件，工具调用除外）'] : []),
    ].join('\n');
  }
  if (k === 'subagent') {
    return [
      `[Subagent result: ${SOURCES.subagent.title}]`,
      `fork point: 文献综述 · 检索策略 · 第 3 轮`,
      `agent: general-purpose · 3 次工具调用`,
      SOURCES.subagent.answer,
    ].join('\n');
  }
  return '';
}

function activeSources() {
  const out = [];
  if (state.note) out.push('note');
  if (state.doc) out.push('doc');
  if (state.subagentRun) out.push('subagent');
  return out;
}
function tokenSum() {
  return activeSources().reduce((n, k) => n + (k === 'conv' && state.refDepth === 'full' ? SOURCES.conv.fullTokens : SOURCES[k].tokens), 0);
}
function assembledPayload(question) {
  const parts = activeSources().map(sourcePayload);
  parts.push(question || '（未填写问题）');
  return parts.join('\n\n');
}

/* ---------- cards ---------- */

function card(kind, x, y, w, h, inner, extra = '') {
  return `<div class="${kind}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px" ${extra}>${inner}</div>`;
}

function turnCard(t, x, y, w, h, opts = {}) {
  const cls = ['node', 'turn'];
  if (opts.agent !== false) cls.push('agent');
  if (opts.root) cls.push('is-root');
  if (opts.fork) cls.push('is-fork');
  if (opts.complete) cls.push('is-complete');
  if (opts.errorTarget) cls.push('is-error-target');
  if (opts.subagentSource) cls.push('is-subagent-source');
  const status = opts.status === 'running' ? dot('running') : '';
  const badge = opts.badge ? `<span class="chip ${opts.badgeKind || ''}">${opts.badge}</span>` : '';
  return card(cls.join(' '), x, y, w, h, `
    <div class="node-head">${t.no ? `<span class="turn-no">#${t.no}</span>` : ''}${status}<span class="spacer"></span>${badge}</div>
    <div class="node-body">
      <div class="headline">${t.title}</div>
      <div class="detail">${t.detail || ''}</div>
      ${t.chips ? chips(t.chips) : ''}
    </div>
  `);
}

function pendingCard(target, x, y, w, h) {
  const count = activeSources().length;
  const rows = [];
  if (state.note) rows.push(ctxChip('note', '材料 · 审计口径', `${fmtTok(SOURCES.note.tokens)} tok`));
  if (state.doc) rows.push(ctxChip('doc', '@ 检索策略评估表.pdf', '@path'));
  if (state.subagentRun) rows.push(ctxChip('subagent', '工具结果 · 子 agent', `${fmtTok(SOURCES.subagent.tokens)} tok`));
  const chipsHtml = rows.length ? rows.join('') : '<span class="ctx-empty">尚未接入画布内容</span>';
  return card('node turn agent is-pending', x, y, w, h, `
    <div class="node-head">
      <span class="turn-no">#${TARGETS[target].no}</span>
      <span class="chip warm">待输入</span>
      <span class="spacer"></span>
      <span class="chip">Agent SDK</span>
    </div>
    <div class="node-body">
      <div class="context-strip">
        <span class="cs-label">将发送</span>
        <span class="cs-total">${fmtTok(tokenSum())} tok · ${count} 项</span>
        <span class="spacer"></span>
        <button class="at-btn" data-at-menu title="接入画布内容">@</button>
      </div>
      <div class="ctx-chips">${chipsHtml}</div>
      <textarea class="followup-input" data-question placeholder="写下这一轮的问题；接入的内容会在后台组装">${esc(state.question)}</textarea>
    </div>
    <div class="node-foot">
      <span class="hint">连线即注入 · 发送后冻结</span>
      <span class="spacer"></span>
      <button class="send-btn" data-send>发送</button>
    </div>
    ${state.menu ? renderAtMenu() : ''}
  `, 'data-inspect="pending"');
}

function ctxChip(kind, label, meta) {
  return `<button class="ctx-chip" data-preview="${kind}" title="查看载荷">
    <span class="ctx-kind">${kind === 'doc' ? '@' : kind === 'subagent' ? '↩' : '▤'}</span>
    <span class="ctx-label">${esc(label)}</span>
    <span class="ctx-meta">${esc(meta)}</span>
  </button>`;
}

function renderAtMenu() {
  const connected = (k) => state[k];
  return `<div class="at-menu" role="menu" aria-label="接入画布内容">
    <div class="at-head">接入画布内容<span class="spacer"></span><span class="at-hint">连线即注入</span></div>
    <button class="at-row ${connected('note') ? 'is-on' : ''}" data-connect="note">
      <span class="at-icon">▤</span>
      <span class="at-copy"><b>审计口径：金额按分计</b><span>材料节点 · ${fmtTok(SOURCES.note.tokens)} tok</span></span>
      <span class="at-state">${connected('note') ? '已接入' : '接入'}</span>
    </button>
    <button class="at-row ${connected('doc') ? 'is-on' : ''}" data-connect="doc">
      <span class="at-icon">@</span>
      <span class="at-copy"><b>检索策略评估表.pdf</b><span>文档 · @path</span></span>
      <span class="at-state">${connected('doc') ? '已接入' : '接入'}</span>
    </button>
    <button class="at-row is-blocked" data-connect="conv">
      <span class="at-icon">↺</span>
      <span class="at-copy"><b>两路口径各自适合什么决策？</b><span>该节点引用了本会话第 3 轮</span></span>
      <span class="at-state">会成环</span>
    </button>
    <div class="at-foot">已接入的项会出现在上下文行；发送时一起冻结。</div>
  </div>`;
}

function sentCard(x, y, w, h) {
  const q = state.sentQuestion || state.question;
  const count = activeSources().length;
  const names = activeSources().map((k) => k === 'doc' ? '评估表.pdf' : k === 'subagent' ? '子 agent 结果' : '审计口径').join(' · ');
  const payload = state.sentPayload || assembledPayload(q);
  const snippet = payload.length > 170 ? `${payload.slice(0, 170).trimEnd()}…` : payload;
  return card('node turn agent is-sent', x, y, w, h, `
    <div class="node-head"><span class="turn-no">#4</span><span class="chip lock">🔒 已冻结</span><span class="spacer"></span><span class="chip">${count} 项</span></div>
    <div class="node-body">
      <div class="headline">${esc(q)}</div>
      <div class="detail">${fmtTok(tokenSum())} tok · ${esc(names)}</div>
      ${chips([{ text: '一次性注入' }, { text: '上游不会自动更新' }])}
      <div class="payload-snippet">${esc(snippet)}</div>
    </div>
    <div class="node-foot"><span class="hint">点击查看冻结载荷</span><span class="spacer"></span><button class="mini-btn" data-inspect="sent">查看</button></div>
  `, 'data-inspect="sent"');
}

function compactPending(no, x, y, w, h, opts = {}) {
  return card('node turn agent is-pending', x, y, w, h, `
    <div class="node-head"><span class="turn-no">#${no}</span><span class="chip warm">待输入</span><span class="spacer"></span><span class="chip">${opts.root ? '根轮' : '下一轮'}</span></div>
    <div class="node-body">
      <div class="headline">${opts.root ? '新会话 · 等待第一句' : '等待输入'}</div>
      <div class="detail">${opts.root ? '空 session 的根轮可直接接收画布注入' : '尚未产生回答'}</div>
    </div>
    <div class="node-foot"><span class="hint">${opts.root ? '根轮是特例' : '@ 或连线接入'}</span><span class="spacer"></span><button class="mini-btn" disabled>发送</button></div>
  `);
}

function convCard(x, y, w, h) {
  const frozen = isFrozenSource('conv');
  const dispatched = state.subagentRun;
  const lock = frozen && !dispatched;
  const canDispatch = !dispatched && !state.sent;
  return card(`node conv ${lock ? 'is-frozen' : ''} ${dispatched ? 'is-subagent-source' : ''}`, x, y, w, h, `
    <div class="node-head">
      <span class="chip accent">compiled context</span>
      ${dispatched ? '<span class="chip subagent">已派发</span>' : ''}
      <span class="spacer"></span>
      ${lock ? '<span class="chip lock">🔒 已冻结</span>' : ''}
      ${canDispatch ? `<button class="mini-btn subagent-btn ${state.cycleAttempt ? 'is-suggested' : ''}" data-subagent>⇢ 作为子 agent 运行…</button>` : ''}
    </div>
    <div class="node-body">
      <div class="headline">两路口径各自适合什么决策？</div>
      <div class="detail">口径 A 用来调检索器；口径 B 用来验收产品。别用 A 证明用户价值。</div>
      ${chips([{ text: '2.1k tok' }, { text: '上游：s1 #3 引用', kind: 'accent' }])}
    </div>
    <div class="node-foot">
      <span class="hint">${dispatched ? '已作为子 agent 输入 · 只读' : '引用只读；回流请派发子 agent'}</span>
      <span class="spacer"></span>
      <button class="mini-btn ${frozen || dispatched ? 'is-locked' : ''}" ${frozen || dispatched ? 'data-locked-edit' : 'data-noop'}>${frozen || dispatched ? '🔒 编辑' : '编辑'}</button>
    </div>
  `, 'data-inspect="source:conv"');
}

function noteCard(x, y, w, h) {
  const frozen = isFrozenSource('note');
  return card(`node note ${frozen ? 'is-frozen' : ''}`, x, y, w, h, `
    <div class="node-head"><span class="chip warm">材料节点</span><span class="spacer"></span>${frozen ? '<span class="chip lock">🔒 已注入 #4</span>' : ''}</div>
    <div class="node-body">
      <div class="headline">审计口径：金额按分计</div>
      <div class="detail">汇率取交易日中间价；原始值与换算依据都要留痕。</div>
    </div>
    <div class="node-foot"><span class="hint">${frozen ? '源节点已冻结' : '可接入下一轮'}</span><span class="spacer"></span><button class="mini-btn ${frozen ? 'is-locked' : ''}" ${frozen ? 'data-locked-edit' : 'data-noop'}>${frozen ? '🔒 编辑' : '编辑'}</button></div>
  `, 'data-inspect="source:note"');
}

function docCard(x, y, w, h) {
  const frozen = isFrozenSource('doc');
  return card(`node doc ${frozen ? 'is-frozen' : ''}`, x, y, w, h, `
    <div class="node-head"><span class="chip">文档</span><span class="spacer"></span>${frozen ? '<span class="chip lock">🔒 已注入 #4</span>' : '<span class="chip">@path</span>'}</div>
    <div class="node-body">
      <div class="headline">检索策略评估表.pdf</div>
      <div class="detail">评估口径、样本与人工标注；运行时由 agent 自行读取。</div>
      ${chips([{ text: '@ /home/kun/work/audit-2026/…' }])}
    </div>
    <div class="node-foot"><span class="hint">${frozen ? '指针已冻结' : '只发路径，不内联正文'}</span><span class="spacer"></span><button class="mini-btn ${frozen ? 'is-locked' : ''}" ${frozen ? 'data-locked-edit' : 'data-noop'}>${frozen ? '🔒 编辑' : '打开'}</button></div>
  `, 'data-inspect="source:doc"');
}

function subagentResultCard(x, y, w, h) {
  return card('node subagent-result', x, y, w, h, `
    <div class="node-head"><span class="chip subagent">子 agent 结果</span><span class="spacer"></span><span class="chip">工具调用</span></div>
    <div class="node-body">
      <div class="headline">口径 A/B 的适用边界</div>
      <div class="detail">口径 A 调检索器，口径 B 验收产品；三条证据来自第 2–3 轮工具输出。</div>
      ${chips([{ text: 'fork 自 #3' }, { text: '3 次工具调用' }])}
    </div>
    <div class="node-foot"><span class="hint">结果进入下一轮</span><span class="spacer"></span><button class="mini-btn" data-inspect="subagent">查看</button></div>
  `, 'data-inspect="subagent"');
}

/* ---------- frames ---------- */

function frameHead(s, opts = {}) {
  const archived = opts.archived;
  return `<div class="frame-head">
      <span class="frame-title">${s.title}</span>
      ${archived ? '<span class="chip red">已归档</span>' : `${dot(s.status)}<span class="frame-meta">${s.statusLabel}</span>`}
      <span class="spacer"></span>
      <span class="frame-meta">${opts.rightMeta || s.meta}</span>
    </div>
    <div class="frame-sub">
      <span class="frame-meta">${s.provider} · ${s.cwd} · ${s.origin}</span>
      <span class="spacer"></span>
      ${opts.action || ''}
    </div>`;
}

function frame(key, x, y, w, h, inner, opts = {}) {
  const cls = ['frame', key];
  if (opts.cls) cls.push(opts.cls);
  return `<div class="${cls.join(' ')}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px" data-session-group="${key}">${inner}</div>`;
}

/* ---------- edges ---------- */

function edgeTitle(kind, e) {
  if (kind === 'cont') return { title: '续接', sub: '同一 session · 全量上下文' };
  if (kind === 'branch') return { title: '分支', sub: '新会话根轮 · 原会话不变' };
  if (kind === 'ref') return { title: '引用', sub: state.refDepth === 'full' ? '全文 · 只读' : '摘要 · 不含工具调用' };
  if (kind === 'sub') return { title: '子 agent 结果', sub: '工具结果 · 无回流连线' };
  if (kind === 'invalid') return { title: '环路', sub: '禁止：上游引用了本会话' };
  return { title: '注入', sub: isFrozenEdge(e) ? '已冻结 · 历史记录' : '一次性 · 发送时冻结' };
}
function edgeToken(kind) {
  if (kind === 'ref') return state.refDepth === 'full' ? '3.1k tok' : '2.1k tok';
  if (kind === 'inj') return `${fmtTok(tokenSum())} tok`;
  if (kind === 'sub') return '2.2k tok';
  if (kind === 'cont') return '全量';
  return '';
}

function renderEdgeChip(e, kind) {
  if (state.selectedEdge !== e.id) return '';
  const t = edgeTitle(kind, e);
  const tok = edgeToken(kind);
  const pos = e.mid;
  const actions = [];
  if (kind === 'inj') {
    actions.push(`<button data-inspect-edge="${e.id}">查看载荷</button>`);
    if (isFrozenEdge(e)) actions.push('<span class="ec-frozen">🔒 已冻结</span>');
    else actions.push(`<button class="danger" data-disconnect="${e.id}">断开</button>`);
  }
  if (kind === 'ref') {
    actions.push(`<button data-inspect-edge="${e.id}">查看引用</button>`);
    if (!state.subagentRun) actions.push(`<button data-ref-depth>${state.refDepth === 'full' ? '改摘要' : '改全文'}</button>`);
  }
  if (kind === 'sub') actions.push(`<button data-inspect="subagent">查看运行</button>`);
  if (kind === 'invalid') actions.push(`<button data-subagent>作为子 agent 运行…</button>`);
  return `<div class="edge-chip" style="left:${pos.x}px;top:${pos.y}px">
    <span class="ec-kind">${t.title}</span><span>${t.sub}</span>
    ${tok ? `<span class="ec-tokens">${tok}</span>` : ''}
    <span class="ec-actions">${actions.join('')}</span>
  </div>`;
}

function renderEdges(list) {
  let svg = '';
  let extras = '';
  for (const e of list) {
    const kind = e.kind;
    const selected = state.selectedEdge === e.id ? ' is-selected' : '';
    const frozen = kind === 'inj' && isFrozenEdge(e) ? ' is-frozen' : '';
    const subFrozen = kind === 'ref' && isDispatchedRef(e) ? ' is-dispatched' : '';
    if (kind === 'invalid') {
      svg += `<path class="edge-path edge-invalid${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-invalid)"></path>`;
    } else if (kind === 'sub') {
      svg += `<path class="edge-path edge-sub${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cont)"></path>`;
    } else if (kind === 'ref') {
      const full = state.refDepth === 'full' ? ' is-full' : '';
      svg += `<path class="edge-path edge-ref${full}${subFrozen}${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cross)"></path>`;
    } else if (kind === 'branch') {
      svg += `<path class="edge-path edge-branch${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cont)"></path>`;
    } else if (kind === 'inj') {
      svg += `<path class="edge-path edge-inj${frozen}${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cross)"></path>`;
    } else {
      svg += `<path class="edge-path edge-cont${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cont)"></path>`;
    }
    extras += kind === 'invalid' && state.selectedEdge !== e.id
      ? `<div class="edge-flag" style="left:${e.mid.x}px;top:${e.mid.y}px">环路 · 禁止</div>`
      : renderEdgeChip(e, kind);
  }
  return `<svg class="edges" viewBox="0 0 ${W} ${H}" aria-hidden="true">${svg}</svg>${extras}`;
}

function edgeList() {
  const list = [
    { id: 'c1', kind: 'cont', d: 'M248,236 L248,246', mid: { x: 248, y: 241 } },
    { id: 'c2', kind: 'cont', d: 'M248,356 L248,366', mid: { x: 248, y: 361 } },
    { id: 'c3', kind: 'cont', d: 'M248,476 L248,486', mid: { x: 248, y: 481 } },
    { id: 'c4', kind: 'cont', d: 'M1280,236 L1280,246', mid: { x: 1280, y: 241 } },
    { id: 'c5', kind: 'cont', d: 'M1280,356 L1280,366', mid: { x: 1280, y: 361 } },
    { id: 'br', kind: 'branch', d: 'M448,421 C520,421 700,181 814,181', mid: { x: 646, y: 294 } },
    { id: 'rf', kind: 'ref', d: 'M48,421 C4,540 4,700 224,780', mid: { x: 86, y: 610 } },
  ];
  if (state.note) list.push({ id: 'inj-note', kind: 'inj', source: 'note', d: 'M620,800 C520,780 400,740 300,696', mid: { x: 452, y: 742 } });
  if (state.doc) list.push({ id: 'inj-doc', kind: 'inj', source: 'doc', d: 'M960,800 C880,720 620,640 448,650', mid: { x: 696, y: 692 } });
  if (state.cycleAttempt) list.push({ id: 'inj-cycle', kind: 'invalid', d: 'M224,780 C224,740 224,720 224,696', mid: { x: 224, y: 730 } });
  if (state.subagentRun) list.push({ id: 'sub-result', kind: 'sub', d: 'M448,421 C468,421 470,521 494,521', mid: { x: 471, y: 491 } });
  return list;
}

/* ---------- status banner ---------- */

function renderBanner() {
  const el = document.getElementById('statusBanner');
  if (state.cycleAttempt) {
    el.hidden = false; el.className = 'status-banner is-error';
    el.innerHTML = `<b>环路被拒绝</b><span>该节点的上游引用了本会话的第 3 轮，再注入回第 4 轮会形成语义环。把它作为子 agent 运行，结果以工具结果回到主会话。</span><button class="banner-btn" data-subagent>作为子 agent 运行…</button>`;
    return;
  }
  if (state.archivedAttempt) {
    el.hidden = false; el.className = 'status-banner is-error';
    el.innerHTML = `<b>目标会话已归档</b><span>归档会话是只读的；先恢复会话，再新建 pending turn。</span><button class="banner-btn" data-state="pending">回到合法目标</button>`;
    return;
  }
  if (state.completedAttempt) {
    el.hidden = false; el.className = 'status-banner is-error';
    el.innerHTML = `<b>已完成轮次不能注入</b><span>改已完成轮次属于 rewind / fork，不是注入。注入目标必须是尚未产生 assistant 回复的 pending turn。</span><button class="banner-btn" data-state="pending">回到 pending turn</button>`;
    return;
  }
  if (state.subagentRun) {
    el.hidden = false; el.className = 'status-banner is-ok';
    el.innerHTML = `<b>子 agent 已运行</b><span>结果作为工具结果进入主会话的下一轮；源分支与上游已改为只读，不画回流线。</span><button class="banner-btn" data-state="pending">看下一轮</button>`;
    return;
  }
  el.hidden = true;
}

/* ---------- inspector ---------- */

function inspectorData() {
  if (!state.inspector) return null;
  if (state.inspector === 'pending') {
    return {
      title: '这一轮将收到什么', sub: TARGETS.s1p.label + ' · 发送时冻结',
      body: assembledPayload(currentQuestion()),
      chips: [`${fmtTok(tokenSum())} tok`, `${activeSources().length} 项`, '按接入顺序组装'],
      note: '这是实时组装结果；session 的“发送”会把这一份载荷冻结进第 4 轮。',
    };
  }
  if (state.inspector === 'sent') {
    return {
      title: '这一轮收到了什么', sub: TARGETS.s1p.label + ' · 已冻结',
      body: state.sentPayload || assembledPayload(state.sentQuestion || state.question),
      chips: ['冻结于发送时', '上游不会更新', `${fmtTok(tokenSum())} tok`],
      note: '源节点与注入边已冻结；如果想改内容，复制节点或 fork 会话。',
    };
  }
  if (state.inspector === 'subagent') {
    return {
      title: '子 agent 运行', sub: 'fork 自 s1 #3 · 独立 session',
      body: [
        `source: 画布分支「${SOURCES.conv.title}」`,
        'fork point: 文献综述 · 检索策略 · 第 3 轮',
        'agent: general-purpose',
        'input: 该分支的 compiled context（Q/A + 上游引用）',
        `result: ${SOURCES.subagent.answer}`,
        'tools: 3 次调用 · Bash / Read / Grep',
        'delivery: 工具结果 → 主会话下一轮',
      ].join('\n'),
      chips: ['工具调用', '无回流连线', '结果可重放'],
      note: '宿主跑的 fork 子 agent 在父 session 里没有原生 tool_use；画布保存运行记录，并把结果作为工具结果送回。',
    };
  }
  if (state.inspector.startsWith('source:')) {
    const k = state.inspector.slice(7);
    const isRef = k === 'conv';
    return {
      title: isRef ? '引用载荷' : '注入载荷',
      sub: isRef ? 's1 #3 → 本节点 · 只读摘要' : `${SOURCES[k].title} → s1 #4`,
      body: sourcePayload(k),
      chips: isRef ? [state.refDepth === 'full' ? '全文' : '摘要', '一级引用', '不含工具调用'] : [fmtTok(SOURCES[k].tokens) + ' tok', isFrozenSource(k) ? '已冻结' : '待发送', '一次性'],
      note: isRef ? '引用只展开一层；源节点后续变化不会自动改写已发送内容。' : (isFrozenSource(k) ? '源节点已冻结；编辑入口只读。' : '发送第 4 轮时，这份载荷会与边一起冻结。'),
    };
  }
  return null;
}

function renderInspector() {
  const d = inspectorData();
  if (!d) return '';
  return `<aside class="inspector" role="dialog" aria-label="载荷查看">
    <div class="inspector-head">
      <div><div class="inspector-title">${esc(d.title)}</div><div class="inspector-sub">${esc(d.sub)}</div></div>
      <span class="spacer"></span>
      <button class="sheet-close" data-close aria-label="关闭">×</button>
    </div>
    <div class="inspector-chips">${d.chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>
    <div class="inspector-body"><pre>${esc(d.body)}</pre></div>
    <div class="inspector-foot">${esc(d.note)}</div>
  </aside>`;
}

/* ---------- render ---------- */

function render() {
  world.className = `world ${zoomMode === 'map' ? 'is-map' : ''}`;
  document.getElementById('canvasSub').textContent = zoomMode === 'map'
    ? '地图层 · 虚线 = 跨上下文'
    : '工作层 · 实线 = 同一上下文，虚线 = 跨上下文';
  document.querySelectorAll('[data-zoom]').forEach((b) => b.classList.toggle('is-on', b.dataset.zoom === zoomMode));
  document.querySelectorAll('.proto-state').forEach((b) => b.classList.toggle('is-on', b.dataset.state === state.demo));

  const s1 = SESSIONS.s1;
  const sent = state.sent;
  const edges = edgeList();

  world.innerHTML = renderEdges(edges) + `
  ${frame('s1', 24, 56, 700, 690, `
    ${frameHead(s1, { action: '<span class="chip">live 会话</span>' })}
    <div class="frame-body">
      ${turnCard(TURNS.t1, 24, 70, 400, 110, { root: true, complete: true })}
      ${turnCard(TURNS.t2, 24, 190, 400, 110, { complete: true })}
      ${turnCard(TURNS.t3, 24, 310, 400, 110, { complete: true, errorTarget: state.completedAttempt, subagentSource: state.subagentRun, badge: state.subagentRun ? '子 agent 输入' : '', badgeKind: 'subagent' })}
      ${sent ? sentCard(24, 430, 400, 210) : pendingCard('s1p', 24, 430, 400, 210)}
      ${state.subagentRun
        ? subagentResultCard(470, 380, 200, 170)
        : `<div class="frame-annotation" style="left:470px;top:70px;width:200px">
             <b>跨边界边</b><br>所有跨上下文的边都是普通虚线；同一 session 内才用实线。
           </div>`}
    </div>
  `)}
  ${frame('s3', 790, 56, 300, 330, `
    ${frameHead(SESSIONS.s3)}
    <div class="frame-body">
      ${turnCard(TURNS.f1, 24, 70, 252, 110, { root: true, fork: true, complete: true })}
      ${turnCard(TURNS.f2, 24, 190, 252, 110, { complete: true })}
    </div>
  `)}
  ${frame('s2', 1130, 56, 300, 470, `
    ${frameHead(SESSIONS.s2)}
    <div class="frame-body">
      ${turnCard(TURNS.u1, 24, 70, 252, 110, { root: true, complete: true })}
      ${turnCard(TURNS.a2, 24, 190, 252, 110, { complete: true })}
      ${compactPending(3, 24, 310, 252, 150)}
    </div>
  `)}
  ${frame('s4', 790, 430, 300, 300, `
    ${frameHead(SESSIONS.s4, { rightMeta: '0 轮 · 根轮待输入', action: '<span class="chip">根轮 = 特例</span>' })}
    <div class="frame-body">
      ${compactPending(1, 24, 70, 252, 150, { root: true })}
      <div class="frame-annotation" style="top:232px"><b>新会话根轮</b> = 空 session 的第一个待输入轮；已有 session 先新建 pending turn。</div>
    </div>
  `)}
  ${frame('s5', 1130, 560, 300, 180, `
    ${frameHead(SESSIONS.s5, { archived: true })}
    <div class="frame-body">
      ${turnCard(TURNS.old1, 24, 70, 252, 58, { complete: true })}
      <div class="archived-target ${state.archivedAttempt ? 'is-error-target' : ''}" style="position:absolute;left:24px;top:138px;width:252px" data-archived-target>⊘ 已归档：不能注入，也不能新建 pending turn</div>
    </div>
  `)}
  ${convCard(24, 780, 400, 180)}
  ${noteCard(470, 800, 300, 130)}
  ${docCard(810, 800, 300, 130)}
  `;

  overlayRoot.innerHTML = renderInspector();
  renderBanner();
  renderLegend();
  renderSidebar();
}

function renderLegend() {
  document.getElementById('legend').innerHTML = `
    <span class="legend-item"><span class="lg-line solid"></span>续接 / 分支</span>
    <span class="legend-item"><span class="lg-line dashed"></span>引用 / 注入</span>
    <span class="legend-item"><span class="lg-dot"></span>冻结 / 只读</span>
  `;
}

function renderSidebar() {
  document.getElementById('sidebarList').innerHTML = SIDE_SESSIONS.map((s) => `
    <div class="side-row ${s.canvas ? 'is-on-canvas' : ''}">
      <div class="side-title">${s.title}</div>
      <div class="side-meta">${s.meta}${s.canvas ? '<span class="side-tag">画布</span>' : ''}${s.archived ? '<span class="side-tag is-archived">只读</span>' : ''}</div>
    </div>
  `).join('');
}

/* ---------- actions ---------- */

function setDemo(demo) {
  initialDemo = DEMOS.includes(demo) ? demo : 'pending';
  const url = new URL(location.href);
  if (initialDemo === 'pending') url.searchParams.delete('state');
  else url.searchParams.set('state', initialDemo);
  history.replaceState(null, '', url);
  resetState();
  render();
}

function send() {
  const q = currentQuestion().trim() || '（未填写问题）';
  state.sentQuestion = q;
  state.sentPayload = assembledPayload(q);
  state.sent = true;
  state.menu = false;
  state.selectedEdge = null;
  state.inspector = 'sent';
  toast('已发送。注入边与源节点已冻结；上游变化不会更新这一轮。', 'ok');
  render();
}

function connect(kind) {
  if (kind === 'conv') {
    state.menu = false;
    state.cycleAttempt = true;
    toast('不能注入：该节点引用了本会话第 3 轮，会形成语义环。改用“作为子 agent 运行…”。', 'error');
    render();
    return;
  }
  if (kind === 'note' || kind === 'doc') {
    state[kind] = !state[kind];
    toast(state[kind] ? '已接入：虚线即注入，发送时冻结。' : '已断开；只影响尚未发送的轮次。', state[kind] ? 'ok' : '');
  }
  state.menu = false;
  state.selectedEdge = null;
  render();
}

function runSubagent() {
  if (state.subagentRun) return;
  state.cycleAttempt = false;
  state.subagentRun = true;
  state.menu = false;
  state.selectedEdge = null;
  state.inspector = 'subagent';
  toast('子 agent 已运行。结果作为工具结果进入下一轮；没有回流连线。', 'ok');
  render();
}

function inspectEdge(id) {
  if (id === 'inj-note') state.inspector = 'source:note';
  else if (id === 'inj-doc') state.inspector = 'source:doc';
  else if (id === 'rf') state.inspector = 'source:conv';
  else if (id === 'sub-result') state.inspector = 'subagent';
  else state.inspector = 'pending';
  state.selectedEdge = null;
  render();
}

/* ---------- events ---------- */

document.addEventListener('input', (e) => {
  if (e.target.matches('[data-question]')) state.question = e.target.value;
});

document.addEventListener('click', (e) => {
  const t = e.target;

  // prototype chrome
  if (t.closest('#resetBtn')) { resetState(); render(); return; }
  const stateBtn = t.closest('[data-state]');
  if (stateBtn) { setDemo(stateBtn.dataset.state); return; }
  const zoomBtn = t.closest('[data-zoom]');
  if (zoomBtn) {
    zoomMode = zoomBtn.dataset.zoom === 'map' ? 'map' : 'work';
    const url = new URL(location.href);
    if (zoomMode === 'map') url.searchParams.set('zoom', 'map'); else url.searchParams.delete('zoom');
    history.replaceState(null, '', url);
    render();
    return;
  }

  const btn = t.closest('button');
  if (btn) {
    if (btn.matches('[data-send]')) { send(); return; }
    if (btn.matches('[data-at-menu]')) { state.menu = !state.menu; render(); return; }
    if (btn.matches('[data-connect]')) { connect(btn.dataset.connect); return; }
    if (btn.matches('[data-subagent]')) { runSubagent(); return; }
    if (btn.matches('[data-close]')) { state.inspector = null; state.menu = false; render(); return; }
    if (btn.matches('[data-preview]')) { state.inspector = `source:${btn.dataset.preview}`; render(); return; }
    if (btn.matches('[data-inspect-edge]')) { inspectEdge(btn.dataset.inspectEdge); return; }
    if (btn.matches('[data-inspect]')) { state.inspector = btn.dataset.inspect; render(); return; }
    if (btn.matches('[data-disconnect]')) {
      const edge = edgeList().find((x) => x.id === btn.dataset.disconnect);
      if (edge && edge.source) state[edge.source] = false;
      state.selectedEdge = null;
      toast('已断开。仅对尚未发送的轮次生效。', 'ok');
      render();
      return;
    }
    if (btn.matches('[data-ref-depth]')) {
      state.refDepth = state.refDepth === 'full' ? 'quote' : 'full';
      toast(state.refDepth === 'full' ? '引用改为全文：token 增加，仍是一级引用。' : '引用改为摘要：只带源节点 Q/A + 来路。', 'ok');
      render();
      return;
    }
    if (btn.matches('[data-locked-edit]')) {
      toast(state.subagentRun
        ? '该节点已作为子 agent 输入，只读。若要继续编辑，先复制节点。'
        : '源节点已注入并冻结；若要修改，先复制节点或 fork 会话。', 'error');
      return;
    }
    if (btn.matches('[data-noop]')) {
      toast('原型只展开 s1 的第 4 轮；其他轮次不提供操作。', '');
      return;
    }
    // a button inside a card should not also open the card inspector
    return;
  }

  if (t.closest('textarea, input')) return;

  const inspectEl = t.closest('[data-inspect]');
  if (inspectEl) { state.inspector = inspectEl.dataset.inspect; state.menu = false; render(); return; }

  const edgeEl = t.closest('[data-edge]');
  if (edgeEl) {
    const edge = edgeList().find((x) => x.id === edgeEl.dataset.edge);
    if (!edge) return;
    if (edge.kind === 'invalid') {
      state.cycleAttempt = true;
      toast('环路：该分支由本会话派生，不能再作为上下文注入回来。改用子 agent。', 'error');
      render();
      return;
    }
    state.selectedEdge = state.selectedEdge === edge.id ? null : edge.id;
    state.inspector = null;
    render();
    return;
  }

  if (t.closest('.edge-chip') || t.closest('.inspector') || t.closest('.at-menu')) return;

  if (!t.closest('.node')) {
    state.selectedEdge = null;
    state.inspector = null;
    state.menu = false;
    render();
  }
});

/* ---------- boot ---------- */

resetState();
render();
