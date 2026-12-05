/* PROTOTYPE, throwaway. Ticket #13.

   Question: how should a single-session bypass conversation be started,
   carried, and distinguished from injection?

   Chosen model: drag a reference out of a session turn.

     plain drag = full reference  -> dotted, whole ancestor chain Q/A
     Alt + drag = single reference -> dashed, source Q/A + question trail

   Depth is chosen at the gesture, never toggled afterwards. Injection is also
   dotted: direction + target (pending turn) and lifecycle distinguish it from
   a reference. References are read-only, enter the bypass node's compiled
   context, never write the session, and exclude tool calls by default.
   Multi-session references are deferred. Cross-boundary derivation is #14.

   The bottom bar is prototype chrome, not part of the design. */

const W = 1460;
const H = 1250;

const SIDE_SESSIONS = [
  { id: 's1', title: '文献综述 · 检索策略', meta: 'Agent SDK · 3 轮 · 2 小时前', canvas: true },
  { id: 's2', title: '审计数据清洗', meta: 'Agent SDK · 14 轮 · 昨天' },
  { id: 's3', title: '分支：替代检索策略', meta: 'Agent SDK · 8 轮 · 3 天前' },
];

const SESSION = {
  title: '文献综述 · 检索策略',
  provider: 'Agent SDK',
  cwd: '~/research/agent-memory',
  status: 'running',
  statusLabel: '运行中',
  meta: '$0.42 · 上下文 38%',
  origin: '侧边栏导入',
};

const TURNS = {
  t1: {
    no: 1,
    q: '比较向量检索与混合检索在长文档问答中的表现',
    a: '建议先定评估口径：段落级召回，还是答案级正确性？',
    chips: [{ text: '1.2k tok' }],
  },
  t2: {
    no: 2,
    q: '段落召回提升，能代表用户体验变好吗？',
    a: '不一定。BM25 补足专名与数字，向量负责语义漂移；建议做一次消融。',
    chips: [{ text: '3 次工具调用' }, { text: '8.4k tok' }],
    tools: 3,
  },
  t3: {
    no: 3,
    q: '消融怎么设计？',
    a: '120 个问题 × 四组配置，记录召回、延迟与成本。',
    chips: [{ text: '5 次工具调用' }, { text: '12.1k tok' }],
    tools: 5,
  },
};

const NOTE = {
  title: '验收指标：答案级正确性',
  detail: '引用命中率 + 答案正确率验收；段落召回只做诊断指标。',
};

const REF_TOKENS = { quote: '0.9k', full: '3.4k' };
const ANCESTORS = { t1: ['t1'], t2: ['t1', 't2'], t3: ['t1', 't2', 't3'] };

const VARIANTS = {
  A: { label: 'A · 拉线引用（定稿）', sub: '工作层 · 普通拖 = 全文（点线） · Alt 拖 = 单轮（虚线）' },
};
const VARIANT_KEYS = ['A'];
const DEMOS = ['initial', 'full', 'summary', 'contrast'];

const params = new URLSearchParams(location.search);
let currentVariant = 'A';
let currentDemo = DEMOS.includes(params.get('state')) ? params.get('state') : 'initial';

let S;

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
  return `<div class="chips">${items.map((c) => `<span class="chip ${c.kind || ''}">${esc(c.text)}</span>`).join('')}</div>`;
}
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function byId(id) { return S.conv.find((n) => n.id === id); }
function toast(msg, kind = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast ${kind ? `is-${kind}` : ''}`;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4600);
}

function rootOf(node) {
  let n = node;
  while (n && n.parent) n = byId(n.parent);
  return n;
}
/* Refs live on the node the edge lands on. Descendants inherit through the
   structural chain in the real graph; the prototype keeps the owning edge
   visible at its own node. */
function refsOf(node) {
  return (node && S.refs[node.id]) || [];
}
function refFor(nodeId, turnId) {
  return (S.refs[nodeId] || []).find((r) => r.turn === turnId) || null;
}
function deepestRef(refs) {
  return [...refs].sort((a, b) => ANCESTORS[b.turn].length - ANCESTORS[a.turn].length)[0] || null;
}
function refDepthFor(nodeId, turnId) {
  const r = refFor(nodeId, turnId);
  return r ? r.depth : 'full';
}
function payloadFor(turnId, depth) {
  const chain = ANCESTORS[turnId];
  const lines = [`[Reference: ${TURNS[turnId].q}]`];
  if (depth === 'quote') {
    const trail = chain.slice(0, -1).map((id) => TURNS[id].q);
    if (trail.length) lines.push(`Trail (upstream questions): ${trail.join(' → ')}`);
    lines.push(`Q: ${TURNS[turnId].q}`, `A: ${TURNS[turnId].a}`);
  } else {
    for (const id of chain) lines.push(`Q: ${TURNS[id].q}`, `A: ${TURNS[id].a}`);
  }
  return lines.join('\n');
}
function refTokensFor(depth) {
  return REF_TOKENS[depth] || REF_TOKENS.quote;
}
function notePayload() {
  return `[Note: ${NOTE.title}]\n${NOTE.detail}`;
}
function pendingQuestion() {
  const el = document.querySelector('[data-pending-q]');
  if (el) return el.value;
  return S.pendingQ || '把旁路的结论整理成下一轮假设。';
}

/* ---------- state ---------- */

function defaultConv() {
  const v = currentVariant;
  if (v === 'B') {
    return [
      {
        id: 'c1', parent: null, x: 900, y: 110, w: 400, h: 300,
        q: '只优化段落召回，用户能感知到差别吗？',
        a: '不能直接感知。用户感知的是答案正确率与引用可追溯性。', sent: true,
      },
      {
        id: 'c2', parent: 'c1', x: 900, y: 440, w: 400, h: 230,
        q: '那用什么指标验收？',
        a: '答案级正确性 + 引用命中率；段落召回降为诊断指标。', sent: true,
      },
    ];
  }
  if (v === 'C') {
    return [
      {
        id: 'c1', parent: null, x: 860, y: 160, w: 420, h: 200,
        q: '只优化段落召回，用户能感知到差别吗？',
        a: '不能直接感知。用户感知的是答案正确率与引用可追溯性。', sent: true,
      },
      {
        id: 'c2', parent: 'c1', x: 860, y: 380, w: 420, h: 180,
        q: '那用什么指标验收？',
        a: '答案级正确性 + 引用命中率；段落召回降为诊断指标。', sent: true,
      },
    ];
  }
  return [
    {
      id: 'c1', parent: null, x: 900, y: 120, w: 400, h: 220,
      q: '只优化段落召回，用户能感知到差别吗？',
      a: '不能直接感知。用户感知的是答案正确率与引用可追溯性。', sent: true,
    },
    {
      id: 'c2', parent: 'c1', x: 900, y: 370, w: 400, h: 200,
      q: '那用什么指标验收？',
      a: '答案级正确性 + 引用命中率；段落召回降为诊断指标。', sent: true,
    },
  ];
}

function resetState() {
  const demo = currentDemo;
  const source = demo === 'full' ? 't3' : 't2';
  const depth = demo === 'summary' ? 'quote' : 'full';
  S = {
    variant: currentVariant,
    demo,
    conv: defaultConv(),
    seq: 2,
    refs: { c1: [{ turn: source, depth }] },
    contrast: demo === 'contrast',
    noteInjected: true,
    sent4: false,
    pendingQ: '把旁路的结论整理成下一轮假设。',
    selectedEdge: null,
    inspector: demo === 'contrast' ? 'inj' : null,
    inspectRoot: 'c1',
    inspectRef: source,
    picker: null,
    help: false,
    drag: null,
    activeConv: 'c1',
    sentPayload: null,
    ignoreClick: false,
  };
}

/* ---------- cards ---------- */

function card(kind, x, y, w, h, inner, extra = '') {
  return `<div class="${kind}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px" ${extra}>${inner}</div>`;
}

function turnCard(t, x, y, w, h, opts = {}) {
  const cls = ['node', 'turn', 'agent'];
  if (opts.root) cls.push('is-root');
  if (opts.contrast) cls.push('is-frozen');
  const handle = opts.drag
    ? `<span class="drag-handle" data-drag="${opts.turnId}" title="拖动 = 全文引用（点线）；按住 Alt 拖 = 单轮引用（虚线）">⇢</span>`
    : '';
  const bypassBtn = opts.bypass
    ? `<button class="mini-btn" data-bypass-turn="${opts.turnId}">旁路提问</button>`
    : '';
  return card(cls.join(' '), x, y, w, h, `
    <div class="node-head">
      <span class="turn-no">#${t.no}</span>
      ${dot(opts.status || 'idle')}
      <span class="spacer"></span>
      ${handle}
      ${opts.badge ? `<span class="chip ${opts.badgeKind || ''}">${opts.badge}</span>` : ''}
    </div>
    <div class="node-body">
      <div class="headline">${esc(t.q)}</div>
      <div class="detail">${esc(t.a)}</div>
      ${t.chips ? chips(t.chips) : ''}
    </div>
    <div class="node-foot">
      <span class="hint">${opts.hint || '只读投影 · 会话轮次'}</span>
      <span class="spacer"></span>
      ${bypassBtn}
    </div>
  `);
}

function convCard(node) {
  const cls = ['node', 'bypass'];
  if (node.isNew) cls.push('is-new');
  const body = node.sent
    ? `<div class="conv-q">${esc(node.q)}</div>
       <div class="conv-a">${esc(node.a)}</div>`
    : `<textarea class="conv-input" data-conv-q="${node.id}" placeholder="问这一轮旁路问题…">${esc(node.q)}</textarea>`;
  const foot = node.sent
    ? `<span class="hint">引用由边携带 · 不写回 session</span>
       <span class="spacer"></span>
       <button class="mini-btn" data-continue="${node.id}">继续追问</button>`
    : `<span class="hint">引用由边携带 · 不写回 session</span>
       <span class="spacer"></span>
       <button class="send-btn" data-send-conv="${node.id}">发送</button>`;
  return card(cls.join(' '), node.x, node.y, node.w, node.h, `
    <div class="node-head">
      <span class="chip accent">画布对话</span>
      <span class="spacer"></span>
      ${node.sent ? '' : '<span class="chip warm">待输入</span>'}
    </div>
    <div class="node-body">
      ${body}
    </div>
    <div class="node-foot">${foot}</div>
  `, `data-conv-id="${node.id}"`);
}

function pendingCard() {
  const q = S.pendingQ;
  const rows = S.noteInjected
    ? `<button class="ref-source" data-inspect-inj>▤ ${esc(NOTE.title)} <span class="ref-meta">0.4k tok</span></button>`
    : '<span class="ref-empty">尚未接入画布内容</span>';
  return card('node turn agent is-pending', 24, 490, 420, 210, `
    <div class="node-head">
      <span class="turn-no">#4</span><span class="chip warm">待输入</span>
      <span class="spacer"></span><span class="chip">Agent SDK</span>
    </div>
    <div class="node-body">
      <div class="ref-row">
        <span class="ref-meta">将发送 ${S.noteInjected ? '1.1k' : '0.7k'} tok · ${S.noteInjected ? 1 : 0} 项</span>
        <span class="spacer"></span>
        <span class="ref-meta">注入是 画布节点 → pending turn</span>
      </div>
      <div style="display:flex;gap:5px;flex-wrap:wrap;margin:3px 0">${rows}</div>
      <textarea class="conv-input" data-pending-q placeholder="写下这一轮的问题；接入的内容后台组装">${esc(q)}</textarea>
    </div>
    <div class="node-foot">
      <span class="hint">连线即注入 · 发送后冻结</span>
      <span class="spacer"></span>
      <button class="send-btn" data-send-pending>发送</button>
    </div>
  `, 'data-inspect="pending"');
}

function sentCard() {
  const payload = S.sentPayload || '';
  const snippet = payload.length > 180 ? `${payload.slice(0, 180).trimEnd()}…` : payload;
  return card('node turn agent is-frozen', 24, 490, 420, 200, `
    <div class="node-head"><span class="turn-no">#4</span><span class="chip lock">🔒 已冻结</span><span class="spacer"></span><span class="chip">注入 1 项</span></div>
    <div class="node-body">
      <div class="headline">${esc(S.pendingQ)}</div>
      <div class="detail">注入载荷已拼进这一轮 user message；源笔记与边一起冻结。</div>
      <div class="payload-snippet" style="margin-top:6px;max-height:56px;overflow:hidden;border:1px dashed #e2d8c4;border-radius:6px;background:#f7f2e7;padding:5px 7px;font:10px/1.45 var(--mono);white-space:pre-wrap">${esc(snippet)}</div>
    </div>
    <div class="node-foot"><span class="hint">点击查看冻结载荷</span><span class="spacer"></span><button class="mini-btn" data-inspect="pending">查看</button></div>
  `, 'data-inspect="pending"');
}

function noteCard() {
  const frozen = S.sent4;
  return card(`node note ${frozen ? 'is-frozen' : ''}`, 96, 800, 300, 130, `
    <div class="node-head"><span class="chip warm">材料节点</span><span class="spacer"></span>${frozen ? '<span class="chip lock">🔒 已注入 #4</span>' : '<span class="chip">可注入</span>'}</div>
    <div class="node-body">
      <div class="headline">${esc(NOTE.title)}</div>
      <div class="detail">${esc(NOTE.detail)}</div>
    </div>
    <div class="node-foot"><span class="hint">${frozen ? '源节点已冻结' : '注入 #4 的待输入轮'}</span><span class="spacer"></span><button class="mini-btn" data-inspect-inj>查看载荷</button></div>
  `, 'data-inspect-inj');
}

/* ---------- frames / thread ---------- */

function frame(x, y, w, h, inner, cls = '') {
  return `<div class="frame s1 ${cls}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px">${inner}</div>`;
}

function sessionFrame() {
  return frame(32, 56, 720, 700, `
    <div class="frame-head">
      <span class="frame-title">${SESSION.title}</span>
      ${dot(SESSION.status)}<span class="frame-meta">${SESSION.statusLabel}</span>
      <span class="spacer"></span>
      <span class="frame-meta">${SESSION.meta}</span>
    </div>
    <div class="frame-sub">
      <span class="frame-meta">${SESSION.provider} · ${SESSION.cwd} · ${SESSION.origin}</span>
      <span class="spacer"></span>
      <span class="chip">live 会话</span>
    </div>
    <div class="frame-body">
      ${turnCard(TURNS.t1, 24, 70, 420, 132, { root: true, hint: 'session #1 · 根轮' })}
      ${turnCard(TURNS.t2, 24, 210, 420, 132, {
        drag: true, turnId: 't2',
        hint: '拖动 = 全文 · Alt 拖 = 单轮',
      })}
      ${turnCard(TURNS.t3, 24, 350, 420, 132, {
        drag: true, turnId: 't3',
        hint: '拖动 = 全文 · Alt 拖 = 单轮',
      })}
      ${S.sent4 ? sentCard() : pendingCard()}
    </div>
  `);
}

/* ---------- edges ---------- */

function refEdges() {
  const out = [];
  for (const node of S.conv) {
    const refs = S.refs[node.id] || [];
    for (const ref of refs) {
      const src = ref.turn;
      const sy = src === 't2' ? 332 : src === 't3' ? 472 : 192;
      const sx = 476;
      const tx = node.x;
      const ty = node.y + Math.min(70, node.h / 2);
      out.push({
        id: `ref-${node.id}-${src}`,
        kind: 'ref',
        src,
        depth: ref.depth,
        convId: node.id,
        d: `M${sx},${sy} C${sx + 150},${sy} ${tx - 170},${ty} ${tx},${ty}`,
        mid: { x: (sx + tx) / 2, y: (sy + ty) / 2 - 18 },
      });
    }
  }
  return out;
}

function edgeList() {
  const list = [
    { id: 'c1', kind: 'cont', d: 'M266,258 L266,266', mid: { x: 266, y: 262 } },
    { id: 'c2', kind: 'cont', d: 'M266,398 L266,406', mid: { x: 266, y: 402 } },
    ...refEdges(),
  ];
  for (const node of S.conv) {
    if (!node.parent) continue;
    const p = byId(node.parent);
    if (!p) continue;
    const x = p.x + p.w / 2;
    const y1 = p.y + p.h;
    const y2 = node.y;
    list.push({
      id: `cont-${node.id}`,
      kind: 'cont',
      d: `M${x},${y1} L${x},${y2}`,
      mid: { x, y: (y1 + y2) / 2 },
    });
  }
  if (S.noteInjected || S.sent4) {
    list.push({
      id: 'inj-note',
      kind: 'inj',
      d: 'M246,800 C220,775 260,730 300,756',
      mid: { x: 258, y: 762 },
    });
  }
  return list;
}

function renderEdgeChip(e) {
  if (S.selectedEdge !== e.id) return '';
  let title = '';
  let sub = '';
  let tok = '';
  let actions = '';
  if (e.kind === 'ref') {
    const depth = e.depth;
    title = '引用';
    sub = depth === 'full' ? '全文 · 整条链 Q/A' : '单轮 · Q/A + trail';
    tok = `${refTokensFor(depth)} tok`;
    actions = `<button data-inspect-ref="${e.src}" data-inspect-root="${e.convId}">查看载荷</button>
      <button class="danger" data-remove-src="${e.convId}" data-remove-turn="${e.src}">移除</button>`;
  } else if (e.kind === 'inj') {
    title = '注入';
    sub = S.sent4 ? '全文 · 已冻结' : '全文 · 发送时冻结';
    tok = '0.4k tok';
    actions = `<button data-inspect-inj>查看载荷</button>
      ${S.sent4 ? '<span class="ec-frozen">🔒 已冻结</span>' : '<button class="danger" data-disconnect-inj>断开</button>'}`;
  } else {
    title = '续接';
    sub = '同一旁路链 · compiled context';
  }
  return `<div class="edge-chip" style="left:${e.mid.x}px;top:${e.mid.y}px">
    <span class="ec-kind">${title}</span><span>${sub}</span>
    ${tok ? `<span class="ec-tokens">${tok}</span>` : ''}
    <span class="ec-actions">${actions}</span>
  </div>`;
}

function renderEdges(list) {
  let svg = '';
  let extras = '';
  for (const e of list) {
    const selected = S.selectedEdge === e.id ? ' is-selected' : '';
    const contrast = S.contrast ? ' is-contrast' : '';
    if (e.kind === 'ref') {
      const full = e.depth === 'full' ? ' is-full' : '';
      svg += `<path class="edge-path edge-ref${full}${selected}${contrast}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cross)"></path>`;
    } else if (e.kind === 'inj') {
      const frozen = S.sent4 ? ' is-frozen' : '';
      svg += `<path class="edge-path edge-inj${frozen}${selected}${contrast}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cross)"></path>`;
    } else {
      svg += `<path class="edge-path edge-cont${selected}" data-edge="${e.id}" d="${e.d}" marker-end="url(#arrow-cont)"></path>`;
    }
    extras += renderEdgeChip(e);
  }
  return `<svg class="edges" viewBox="0 0 ${W} ${H}" aria-hidden="true">${svg}</svg>${extras}`;
}

/* ---------- sidebar / legend / banner ---------- */

function renderSidebar() {
  document.getElementById('sidebarList').innerHTML = SIDE_SESSIONS.map((s) => `
    <div class="side-row ${s.canvas ? 'is-on-canvas' : ''}">
      <div class="side-title">${s.title}</div>
      <div class="side-meta">${s.meta}${s.canvas ? '<span class="side-tag">画布</span>' : ''}</div>
    </div>
  `).join('');
}

function renderLegend() {
  document.getElementById('legend').innerHTML = `
    <span class="legend-item"><span class="lg-line solid"></span>续接 / 分支</span>
    <span class="legend-item"><span class="lg-line dashed"></span>单轮引用</span>
    <span class="legend-item"><span class="lg-line dotted"></span>全文引用 / 注入</span>
    <span class="legend-item"><span class="lg-dot"></span>只读 / 冻结</span>
  `;
}

function renderBanner() {
  const el = document.getElementById('statusBanner');
  if (S.contrast) {
    el.hidden = false;
    el.className = 'status-banner is-info';
    const refTurn = (S.refs.c1 && S.refs.c1[0] && S.refs.c1[0].turn) || 't2';
    el.innerHTML = `<b>虚线 = 单轮 · 点线 = 全文</b><span>单轮引用（session 轮 → 画布节点）只带源轮 Q/A + 上游问题 Trail；全文引用带整条链 Q/A。注入（画布节点 → pending turn）送的是完整 compiled context，所以也是点线；方向与目标状态区分角色。</span>
      <button class="banner-btn" data-inspect-ref="${refTurn}" data-inspect-root="c1">看引用</button>
      <button class="banner-btn" data-inspect-inj>看注入</button>`;
    return;
  }
  if (S.sent4) {
    el.hidden = false;
    el.className = 'status-banner is-ok';
    el.innerHTML = `<b>注入已发送</b><span>源笔记与注入边一起冻结；旁路引用不受影响——它不写 session，只进入画布节点的上下文。</span>`;
    return;
  }
  el.hidden = true;
}

/* ---------- inspector / picker / help ---------- */

function inspectorData() {
  if (!S.inspector) return null;
  if (S.inspector === 'ref') {
    const turn = S.inspectRef || 't2';
    const rootId = S.inspectRoot || 'c1';
    const item = refFor(rootId, turn);
    const depth = item ? item.depth : 'full';
    return {
      title: '引用载荷',
      sub: `s1 #${TURNS[turn].no} → ${rootId} · ${depth === 'full' ? '全文（整条链）' : '单轮（Q/A + trail）'}`,
      chips: [depth === 'full' ? '全文' : '单轮', '跨边界引用', `工具调用 ${TURNS[turn].tools || 0} 次未入块`, `${refTokensFor(depth)} tok`],
      body: payloadFor(turn, depth),
      note: '线型在拉线时决定：普通拖 = 全文（点线），Alt 拖 = 单轮（虚线）；之后不改线型，改类型就删线重画。引用只读，不写回 session。',
    };
  }
  if (S.inspector === 'inj') {
    return {
      title: S.sent4 ? '这一轮收到了什么' : '这一轮将收到什么',
      sub: `验收指标笔记 → s1 #4 · ${S.sent4 ? '已冻结' : '一次性注入'}`,
      chips: ['全文 · 点线', '0.4k tok', S.sent4 ? '已冻结' : '待发送', '一次性'],
      body: `${notePayload()}\n\n${S.pendingQ}`,
      note: '注入是画布节点 → pending turn 的全文跨边界引用，用点线。它送的是完整 compiled context，发送后源节点与边冻结；引用边只读，不写回 session。',
    };
  }
  if (S.inspector === 'pending') {
    const body = S.sent4
      ? (S.sentPayload || `${notePayload()}\n\n${S.pendingQ}`)
      : `${notePayload()}\n\n${pendingQuestion()}`;
    return {
      title: S.sent4 ? '这一轮收到了什么' : '这一轮将收到什么',
      sub: `s1 #4 · ${S.sent4 ? '已冻结' : '发送时冻结'}`,
      chips: [S.noteInjected ? '1 项' : '0 项', '全文 · 点线', S.sent4 ? '已冻结' : '待发送'],
      body,
      note: S.sent4
        ? '源笔记与注入边已冻结；改内容需要复制节点或 fork 会话。'
        : '这是实时组装结果；旁路的引用边不会进入这个 session 轮次。注入用点线，因为送的是完整 compiled context。',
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

function renderPicker() {
  if (!S.picker) return '';
  const conv = byId(S.picker.convId);
  const selected = conv ? (S.refs[rootOf(conv).id] || []) : [];
  const row = (id, disabled = false) => {
    const t = TURNS[id];
    const on = selected.includes(id);
    return `<button class="picker-row ${on ? 'is-on' : ''}" data-pick-turn="${id}" ${disabled ? 'disabled' : ''}>
      <span class="pr-no">#${t.no}</span>
      <span class="pr-copy"><b>${esc(t.q)}</b><span>${esc(t.a)}</span><span>${t.tools || 0} 次工具调用 · 默认排除</span></span>
      <span class="pr-state">${disabled ? '后续版本' : on ? '已引用' : '引用'}</span>
    </button>`;
  };
  return `<aside class="picker" role="dialog" aria-label="选择会话轮次">
    <div class="picker-head">
      <div><div class="picker-title">引用会话轮次</div><div class="picker-sub">只读摘要；工具调用默认不进入引用块。本期只允许单会话引用。</div></div>
      <span class="spacer"></span>
      <button class="sheet-close" data-close aria-label="关闭">×</button>
    </div>
    <div class="picker-list">
      <div class="picker-session">文献综述 · 检索策略 <span class="hint">当前画布</span></div>
      ${row('t1')}${row('t2')}${row('t3')}
      <div class="picker-session">审计数据清洗 <span class="hint">未导入本画布</span></div>
      <div class="picker-row" disabled><span class="pr-no">#1</span><span class="pr-copy"><b>清洗 2026 Q1 审计流水</b><span>多会话引用留到后续版本</span></span><span class="pr-state">后续版本</span></div>
    </div>
    <div class="picker-foot">同一链上的两轮只会保留最深的一项：上游自动成为 Trail，不重复注入。</div>
  </aside>`;
}

function renderHelp() {
  if (!S.help) return '';
  return `<div class="help-panel" role="dialog" aria-label="引用与注入的区别">
    <div class="help-head">
      <div><div class="help-title">单轮 / 全文 / 注入</div><div class="help-sub">三种关系都是跨边界引用；线型只表示带多少，方向与目标表示去哪。</div></div>
      <span class="spacer"></span>
      <button class="sheet-close" data-close aria-label="关闭">×</button>
    </div>
    <div class="help-body">
      <table class="compare">
        <tr><th></th><th>单轮引用</th><th>全文引用</th><th>注入</th></tr>
        <tr><td>线型</td><td><span class="dash"></span>虚线</td><td><span class="dash full"></span>点线</td><td><span class="dash full"></span>点线</td></tr>
        <tr><td>方向</td><td colspan="2">session 轮 → 画布对话节点</td><td>画布节点 / 材料 → pending turn</td></tr>
        <tr><td>载荷</td><td>源轮 Q/A + 上游问题 Trail；排除工具调用</td><td>整条祖先链 Q/A + 源轮 Q/A；排除工具调用</td><td>源节点完整 compiled context；<code>[Note]</code> / <code>@path</code></td></tr>
        <tr><td>读 / 写</td><td colspan="2">只读；不写回 session，不进 session 上下文</td><td>一次性写入下一轮 user message</td></tr>
        <tr><td>生命周期</td><td colspan="2">随旁路编译上下文每轮重建；源变了，下一轮自动用新内容</td><td>发送时冻结；之后源节点与边只读</td></tr>
        <tr><td>怎么创建</td><td>按住 Alt 拖出</td><td>普通拖出</td><td>普通拖到 pending turn</td></tr>
      </table>
      <div class="help-note">一句话：<b>引用是“看一眼会话”；注入是“把画布内容送进会话”。</b>线型不提供切换按钮：画错就删线重画。同 session 的回流不画连线，走子 agent 工具结果。</div>
    </div>
  </div>`;
}

/* ---------- variant annotations ---------- */

function variantAnnotation() {
  return `<div class="frame-annotation" style="left:900px;top:600px;width:400px">
    <b>拉线即引用：普通拖 = 全文，Alt 拖 = 单轮</b><br>点线带整条祖先链 Q/A；虚线只带源轮 Q/A + 上游问题 Trail。引用边挂在落点节点上，追问由原生结构链继承；节点里没有引用列表，也没有全文/摘要按钮。同一链上更深的全文引用吸收祖先引用。
  </div>`;
}

function newBypassCard() {
  if (S.variant !== 'B') return '';
  const hasUnsaved = S.conv.some((n) => !n.parent && !n.sent && n.isNew);
  if (hasUnsaved) return '';
  return `<button class="new-node-card" data-new-bypass style="left:900px;top:700px;width:400px;height:96px">
    ＋ 新建旁路对话节点<span>先建节点，再从引用托盘选择会话轮次</span>
  </button>`;
}

/* ---------- render ---------- */

function render() {
  const v = VARIANTS[S.variant];
  document.getElementById('canvasSub').textContent = v.sub;
  const labelEl = document.getElementById('variantLabel');
  if (labelEl) labelEl.textContent = v.label;
  document.querySelectorAll('.proto-state').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.demo === S.demo);
  });

  const edges = edgeList();
  const convHtml = S.conv.map(convCard).join('');

  world.innerHTML = `${renderEdges(edges)}
    <svg class="drag-path" id="dragLayer" viewBox="0 0 ${W} ${H}" aria-hidden="true"></svg>
    ${sessionFrame()}
    ${convHtml}
    ${noteCard()}
    ${variantAnnotation()}
  `;

  overlayRoot.innerHTML = `${renderInspector()}${renderPicker()}${renderHelp()}`;
  renderBanner();
  renderLegend();
  renderSidebar();
}

/* ---------- model actions ---------- */

function addRef(convId, turnId, depth = 'full') {
  const node = byId(convId);
  if (!node) return;
  const cur = S.refs[convId] || [];
  const existing = cur.find((r) => r.turn === turnId);
  if (existing) {
    if (depth === 'full' && existing.depth !== 'full') {
      existing.depth = 'full';
      toast(`同一引用升级为全文（点线）。`, 'ok');
    } else {
      toast(`#${TURNS[turnId].no} 已在引用中（${existing.depth === 'full' ? '全文' : '单轮'}）。`);
    }
    S.inspectRoot = convId;
    S.inspectRef = turnId;
    S.selectedEdge = null;
    return;
  }

  const deeperFull = cur.find((r) => r.depth === 'full' && r.turn !== turnId && ANCESTORS[r.turn].includes(turnId));
  if (deeperFull) {
    toast(`已有更深的全文 #${TURNS[deeperFull.turn].no}，覆盖这一轮；不重复引用。`);
    return;
  }

  if (depth === 'full') {
    const absorbed = cur.filter((r) => r.turn !== turnId && ANCESTORS[turnId].includes(r.turn));
    S.refs[convId] = cur.filter((r) => !absorbed.some((a) => a.turn === r.turn)).concat({ turn: turnId, depth });
    toast(absorbed.length
      ? `全文引用吸收上游 ${absorbed.map((a) => `#${TURNS[a.turn].no}`).join('、')}；同一链只保留最深全文。`
      : `已引用 #${TURNS[turnId].no}：全文点线，整条链 Q/A；工具调用不入块。`, 'ok');
  } else {
    S.refs[convId] = [...cur, { turn: turnId, depth }];
    toast(`已引用 #${TURNS[turnId].no}：单轮虚线，源轮 Q/A + 上游问题 Trail。`, 'ok');
  }
  S.activeConv = convId;
  S.inspectRoot = convId;
  S.inspectRef = turnId;
  S.selectedEdge = null;
}

function removeRef(convId, turnId) {
  S.refs[convId] = (S.refs[convId] || []).filter((r) => r.turn !== turnId);
  if (S.inspectRef === turnId && S.inspectRoot === convId) S.inspectRef = null;
  S.selectedEdge = null;
  toast('已移除引用；旁路节点保留。', 'ok');
}

function createRoot(turnId, dropX, dropY, depth = 'full') {
  const id = `c${++S.seq}`;
  const node = {
    id, parent: null,
    x: clamp(dropX - 200, 790, 1000),
    y: clamp(dropY - 70, 90, 900),
    w: 400, h: 220,
    q: '只优化段落召回，用户能感知到差别吗？',
    a: '', sent: false, isNew: true,
  };
  S.conv.push(node);
  S.refs[id] = [{ turn: turnId, depth }];
  S.activeConv = id;
  S.inspectRoot = id;
  S.inspectRef = turnId;
  toast(`已从 #${TURNS[turnId].no} 拉出${depth === 'full' ? '全文（点线）' : '单轮（虚线）'}引用；填写问题后发送。`, 'ok');
}

function sendConv(id) {
  const n = byId(id);
  if (!n) return;
  n.q = (n.q || '').trim();
  if (!n.q) { toast('先写一个问题。', 'error'); return; }
  n.a = n.parent
    ? '答案级正确性 + 引用命中率；段落召回降为诊断指标。'
    : '不能直接感知。用户感知的是答案正确率与引用可追溯性。';
  n.sent = true;
  n.isNew = false;
  toast('已发送。旁路不写回 session；引用随每轮编译上下文重建。', 'ok');
  render();
}

function continueConv(id) {
  const parent = byId(id);
  if (!parent) return;
  const id2 = `c${++S.seq}`;
  const y = clamp(parent.y + parent.h + 28, 90, 1180 - 200);
  const child = {
    id: id2, parent: id, x: parent.x, y: y, w: parent.w, h: 200,
    q: '', a: '', sent: false, isNew: true,
  };
  S.conv.push(child);
  S.activeConv = id2;
  render();
  const el = document.querySelector(`[data-conv-q="${id2}"]`);
  if (el) el.focus();
}

function sendPending() {
  const q = pendingQuestion().trim() || '（未填写问题）';
  S.pendingQ = q;
  S.sentPayload = `${S.noteInjected ? `${notePayload()}\n\n` : ''}${q}`;
  S.sent4 = true;
  toast('已发送。注入边与源笔记一起冻结；引用边不受影响。', 'ok');
  render();
}

/* ---------- drag (variant A) ---------- */

function portFor(turnId) {
  const y = turnId === 't2' ? 332 : turnId === 't3' ? 472 : 192;
  return { x: 476, y };
}

function drawDragPath(from, to, depth = 'full') {
  const layer = document.getElementById('dragLayer');
  if (!layer) return;
  const style = depth === 'full'
    ? 'stroke-dasharray:1 5;stroke-linecap:round;stroke-width:3'
    : 'stroke-dasharray:7 5;stroke-width:2';
  layer.innerHTML = `<path style="${style}" d="M${from.x},${from.y} C${from.x + 120},${from.y} ${to.x - 140},${to.y} ${to.x},${to.y}" marker-end="url(#arrow-cross)"></path>`;
}

function clearDragPath() {
  const layer = document.getElementById('dragLayer');
  if (layer) layer.innerHTML = '';
}

/* ---------- events ---------- */

document.addEventListener('input', (e) => {
  if (e.target.matches('[data-conv-q]')) {
    const n = byId(e.target.dataset.convQ);
    if (n) n.q = e.target.value;
  }
  if (e.target.matches('[data-pending-q]')) S.pendingQ = e.target.value;
});

document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('[data-drag]');
  if (!h || S.variant !== 'A') return;
  e.preventDefault();
  const rect = world.getBoundingClientRect();
  const depth = e.altKey ? 'quote' : 'full';
  S.drag = { from: h.dataset.drag, x: e.clientX - rect.left, y: e.clientY - rect.top, depth };
  drawDragPath(portFor(S.drag.from), S.drag, depth);
  toast(depth === 'full'
    ? '全文引用（点线）：拖到空白处新建旁路节点，或拖到已有节点上。按住 Alt 拖 = 单轮。'
    : '单轮引用（虚线）：只带源轮 Q/A + 上游问题 Trail。');
});

document.addEventListener('pointermove', (e) => {
  if (!S.drag) return;
  const rect = world.getBoundingClientRect();
  S.drag.x = e.clientX - rect.left;
  S.drag.y = e.clientY - rect.top;
  drawDragPath(portFor(S.drag.from), S.drag, S.drag.depth);
});

document.addEventListener('pointerup', (e) => {
  if (!S.drag) return;
  const d = S.drag;
  S.drag = null;
  clearDragPath();
  S.ignoreClick = true;
  setTimeout(() => { S.ignoreClick = false; }, 0);
  const target = document.elementFromPoint(e.clientX, e.clientY);
  const conv = target && target.closest('[data-conv-id]');
  if (conv) {
    addRef(conv.dataset.convId, d.from, d.depth);
    render();
    return;
  }
  const rect = world.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  if (x > 780 && x < 1360 && y > 80 && y < 1200) {
    createRoot(d.from, x, y, d.depth);
    render();
  } else {
    toast('请拖到会话分区右侧的空白画布。', 'error');
  }
});

document.addEventListener('click', (e) => {
  const t = e.target;
  if (S.ignoreClick) return;

  if (t.closest('#resetBtn')) {
    resetState();
    render();
    return;
  }
  if (t.closest('[data-help]')) { S.help = true; S.picker = null; render(); return; }
  const demoBtn = t.closest('[data-demo]');
  if (demoBtn) { setDemo(demoBtn.dataset.demo); return; }

  const btn = t.closest('button');
  if (btn) {
    if (btn.matches('[data-close]')) {
      S.inspector = null; S.picker = null; S.help = false; render(); return;
    }
    if (btn.matches('[data-send-conv]')) { sendConv(btn.dataset.sendConv); return; }
    if (btn.matches('[data-continue]')) { continueConv(btn.dataset.continue); return; }
    if (btn.matches('[data-send-pending]')) { sendPending(); return; }
    if (btn.matches('[data-inspect-ref]')) {
      S.inspectRoot = btn.dataset.inspectRoot || S.inspectRoot || 'c1';
      S.inspectRef = btn.dataset.inspectRef;
      S.inspector = 'ref'; S.picker = null; render(); return;
    }
    if (btn.matches('[data-inspect-inj]')) { S.inspector = 'inj'; S.picker = null; render(); return; }
    if (btn.matches('[data-remove-src]')) {
      removeRef(btn.dataset.removeSrc, btn.dataset.removeTurn);
      render(); return;
    }
    if (btn.matches('[data-open-picker]')) {
      S.picker = { convId: btn.dataset.openPicker };
      S.inspector = null;
      render(); return;
    }
    if (btn.matches('[data-pick-turn]')) {
      addRef(S.picker.convId, btn.dataset.pickTurn);
      render(); return;
    }
    if (btn.matches('[data-disconnect-inj]')) {
      S.noteInjected = false;
      S.selectedEdge = null;
      toast('已断开注入；只影响尚未发送的轮次。', 'ok');
      render(); return;
    }
    if (btn.matches('[data-bypass-turn]')) {
      const turnId = btn.dataset.bypassTurn;
      let root = S.conv.find((n) => !n.parent);
      if (!root) {
        createRoot(turnId, 1080, 260);
        root = S.conv.find((n) => !n.parent);
      } else {
        addRef(root.id, turnId);
      }
      S.inspector = 'ref';
      S.inspectRef = turnId;
      toast(`旁路线程已挂在 #${TURNS[turnId].no} 上；继续追问时引用随本轮上下文重建。`, 'ok');
      render(); return;
    }
    if (btn.matches('[data-new-bypass]')) {
      const id = `c${++S.seq}`;
      S.conv.push({
        id, parent: null, x: 900, y: 620, w: 400, h: 300,
        q: '', a: '', sent: false, isNew: true,
      });
      S.refs[id] = [];
      S.activeConv = id;
      S.picker = { convId: id };
      render(); return;
    }
    if (btn.matches('[data-policy]')) {
      S.firstOnly = btn.dataset.policy === 'first';
      toast(S.firstOnly
        ? '仅首轮携带引用：追问依赖旁路链自身上下文，不再重复注入 session 原文。'
        : '每轮携带引用：编译上下文每轮重建，引用随本轮再次发送。', 'ok');
      render(); return;
    }
    if (btn.matches('[data-inspect]')) {
      S.inspector = btn.dataset.inspect; S.picker = null; render(); return;
    }
    return;
  }

  if (t.closest('textarea, input')) return;

  const refEl = t.closest('[data-inspect-ref]');
  if (refEl) {
    S.inspectRef = refEl.dataset.inspectRef;
    S.inspector = 'ref';
    S.picker = null;
    render();
    return;
  }

  const edgeEl = t.closest('[data-edge]');
  if (edgeEl) {
    const edge = edgeList().find((x) => x.id === edgeEl.dataset.edge);
    if (!edge) return;
    S.selectedEdge = S.selectedEdge === edge.id ? null : edge.id;
    S.inspector = null;
    S.picker = null;
    render();
    return;
  }

  if (t.closest('.edge-chip') || t.closest('.inspector') || t.closest('.picker') || t.closest('.help-panel')) return;

  if (!t.closest('.node') && !t.closest('.new-node-card') && !t.closest('.tray') && !t.closest('.ref-row')) {
    S.selectedEdge = null;
    S.inspector = null;
    S.picker = null;
    S.help = false;
    render();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, [contenteditable]')) return;
  if (e.key === 'Escape') {
    S.inspector = null; S.picker = null; S.help = false; S.selectedEdge = null; render();
  }
});

/* ---------- boot ---------- */

function updateUrl() {
  const url = new URL(location.href);
  if (currentVariant === 'A') url.searchParams.delete('variant');
  else url.searchParams.set('variant', currentVariant);
  if (currentDemo === 'initial') url.searchParams.delete('state');
  else url.searchParams.set('state', currentDemo);
  history.replaceState(null, '', url);
}

function setVariant(v) {
  currentVariant = v;
  currentDemo = 'initial';
  updateUrl();
  resetState();
  render();
}

function setDemo(d) {
  currentDemo = d;
  updateUrl();
  resetState();
  render();
}

updateUrl();
resetState();
render();
