/* PROTOTYPE, throwaway. Ticket #22.

   Question: how does a subagent dispatch look on the canvas? #16 / ADR 0008
   fixed the semantics:
   - S's model starts a canvas subagent in a normal dispatch turn;
   - the branch payload is not in S's history; the subagent reads it;
   - the result is the same turn's native tool_result;
   - the result is shown inside that turn's Agent card.

   #22 decision: no separate result child, no return rail. The result lives in
   the dispatch turn; B only carries a status badge that jumps to #4. The state
   switcher is prototype chrome, not design. */

const W = 1460;
const H = 1060;

const SESSION = {
  id: 's1',
  title: '检索策略评估',
  provider: 'Agent SDK',
  cwd: '~/research/agent-memory',
  origin: '侧边栏导入',
  meta: '$0.42 · 上下文 38%',
};

const SIDE_SESSIONS = [
  { id: 's1', title: '检索策略评估', meta: 'Agent SDK · 4 轮 · 刚刚', canvas: true },
  { id: 's2', title: '审计数据清洗', meta: 'Agent SDK · 14 轮 · 昨天', canvas: false },
  { id: 's3', title: '分支：替代检索策略', meta: 'Agent SDK · 8 轮 · 3 天前', canvas: true, branch: true },
  { id: 's5', title: '审计数据清洗（旧）', meta: 'Agent SDK · 已归档 · 上周', canvas: false, archived: true },
];

const TURNS = {
  t1: { no: 1, title: '比较向量检索与混合检索在长文档问答中的表现', detail: '先确定评估口径：段落级召回，还是答案级正确性？', chips: [{ text: '1.2k tok' }] },
  t2: { no: 2, title: '建议先定评估口径', detail: '段落召回与答案正确率要分开测；混合检索的收益主要在专名与数字。', chips: [{ text: '3 次工具调用' }, { text: '8.4k tok' }] },
  t3: { no: 3, title: '评测集与消融配置', detail: '120 个问题 × 四组配置；记录召回、延迟与成本。', chips: [{ text: '5 次工具调用' }, { text: '12.1k tok' }] },
};

const BRANCH = {
  root: {
    title: '两路口径各自适合什么决策？',
    detail: '口径 A 调检索器；口径 B 验收产品。',
    tokens: '3.1k tok',
    ref: '检索策略评估 #2',
  },
  follow: {
    title: '三条证据分别支持哪个口径？',
    detail: '需要区分检索器调参与产品验收的证据链。',
  },
};

const DISPATCH_TEXT = '用子代理整理这两路口径的适用边界，并标注每条证据的来源。';

const RUN = {
  id: 'run_7f3a',
  agentId: 'agent_01HX7F3A',
  toolUseId: 'toolu_01Qp8x',
  started: '14:02:11',
  ended: '14:04:25',
  duration: '2m 14s',
  usage: '8.2k tok（已上报）',
  tools: '3 次 · get_canvas_branch / Read / Grep',
  sidechain: 'subagents/agent_7f3a.jsonl',
  report: [
    '口径 A（段落召回）用于检索器调参；口径 B（答案正确率）用于产品验收。',
    '',
    '证据 1：第 2 轮工具输出——BM25 补足专名与数字的召回。',
    '证据 2：评测集说明——120 个问题 × 四组配置，召回与正确率分开记录。',
    '证据 3：消融结果——混合检索在段落召回上更稳，但答案正确率未显著提升。',
  ].join('\n'),
  summary: '口径 A 调检索器，口径 B 验收产品；三条证据分别来自第 2 轮工具输出与评测集说明。',
  errors: {
    failed: 'exit code 1\n子代理在读取分支载荷后中断：tool output exceeded the configured limit.',
    permission: 'permission denied\n工具 Bash 的调用被拒绝（策略：ask → deny）。审批记录已保留。',
    timeout: 'timeout\n运行超过 30:00 上限；host 已调用 stopTask。',
    cancelled: 'cancelled\n用户中止了 dispatch turn；已产生的子代理轨迹保留。',
    empty: 'completed with empty result\n子代理已完成，但 tool_result 为空。',
  },
};

const STATES = [
  { key: 'idle', label: '未派发' },
  { key: 'prefill', label: '已预填' },
  { key: 'running', label: '运行中' },
  { key: 'approval', label: '待审批' },
  { key: 'completed', label: '已完成' },
  { key: 'empty', label: '空结果' },
  { key: 'failed', label: '失败' },
  { key: 'permission', label: '权限拒绝' },
  { key: 'cancelled', label: '已取消' },
  { key: 'timeout', label: '超时' },
  { key: 'collapsed', label: '卡片折叠' },
  { key: 'retry', label: '重试预填' },
];
const STATE_KEYS = STATES.map((s) => s.key);

const STATUS_META = {
  running: { label: '运行中', cls: 'running', chip: 'green' },
  approval: { label: '等待审批', cls: 'approval', chip: 'warm' },
  completed: { label: '已完成', cls: 'completed', chip: 'green' },
  empty: { label: '已完成 · 空结果', cls: 'empty', chip: 'warm' },
  failed: { label: '失败', cls: 'failed', chip: 'red' },
  permission: { label: '失败 · 权限被拒绝', cls: 'permission', chip: 'red' },
  cancelled: { label: '已取消', cls: 'cancelled', chip: 'gray' },
  timeout: { label: '已超时', cls: 'timeout', chip: 'red' },
};
const TERMINAL = new Set(['completed', 'empty', 'failed', 'permission', 'cancelled', 'timeout']);

const params = new URLSearchParams(location.search);
let initialDemo = STATE_KEYS.includes(params.get('state')) ? params.get('state') : 'idle';

let state;
let timer = null;

function resetState() {
  state = {
    demo: initialDemo,
    inspector: null,
    selectedEdge: null,
    elapsed: initialDemo === 'running' ? 92 : initialDemo === 'approval' ? 151 : 0,
    runNo: 1,
    history: [],
    retryFrom: 'failed',
    collapsed: initialDemo === 'collapsed',
    highlight: false,
  };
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
function dot(kind) { return `<span class="status-dot dot-${kind}"></span>`; }
function chips(items) {
  return `<div class="chips">${items.map((c) => `<span class="chip ${c.kind || ''}">${esc(c.text)}</span>`).join('')}</div>`;
}
function fmtElapsed(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function toast(msg, kind = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast ${kind ? `is-${kind}` : ''}`;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4600);
}

function isDispatched() { return !['idle', 'prefill'].includes(state.demo); }
function hasRetryPending() { return state.demo === 'retry'; }
function isCollapsed() { return state.demo === 'collapsed' || state.collapsed; }
function currentStatus() {
  if (state.demo === 'collapsed') return 'completed';
  if (state.demo === 'retry') return state.retryFrom || 'failed';
  return Object.hasOwn(STATUS_META, state.demo) ? state.demo : null;
}
function isTerminalStatus(s) { return TERMINAL.has(s); }
function statusShort(s) {
  return {
    running: '运行中', approval: '待审批', completed: '已完成', empty: '空结果',
    failed: '失败', permission: '权限拒绝', cancelled: '已取消', timeout: '超时',
  }[s] || '已派发';
}
function dispatchHeight() {
  if (state.demo === 'idle') return 170;
  if (state.demo === 'prefill') return 250;
  if (isCollapsed()) return 250;
  if (state.demo === 'approval') return 385;
  if (state.demo === 'running') return 330;
  if (state.demo === 'completed') return 430;
  if (state.demo === 'empty') return 330;
  if (state.demo === 'retry') return 380;
  if (['failed', 'permission', 'cancelled', 'timeout'].includes(state.demo)) return 365;
  return 300;
}

/* ---------- cards ---------- */

function card(kind, x, y, w, h, inner, extra = '') {
  return `<div class="${kind}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px" ${extra}>${inner}</div>`;
}

function turnCard(t, x, y, w, h, opts = {}) {
  const cls = ['node', 'turn'];
  if (opts.readonly) cls.push('is-readonly');
  if (opts.cls) cls.push(opts.cls);
  const badge = opts.badge ? `<span class="chip ${opts.badgeKind || ''}">${opts.badge}</span>` : '';
  return card(cls.join(' '), x, y, w, h, `
    <div class="node-head">${t.no ? `<span class="turn-no">#${t.no}</span>` : ''}<span class="spacer"></span>${badge}</div>
    <div class="node-body">
      <div class="headline">${esc(t.title)}</div>
      <div class="detail">${esc(t.detail || '')}</div>
      ${t.chips ? chips(t.chips) : ''}
    </div>
  `);
}

function branchRootCard() {
  const dispatched = isDispatched();
  const prefill = state.demo === 'prefill';
  const cls = ['node', 'conv'];
  if (dispatched) cls.push('is-dispatched');
  const status = currentStatus();
  const headBadge = dispatched
    ? `<button class="chip subagent chip-btn" data-jump-dispatch title="跳到第 4 轮 Agent 卡片">已派发 · ${statusShort(status)}</button>`
    : prefill
      ? '<span class="chip warm">待派发</span>'
      : '';
  const action = dispatched
    ? '<span class="hint">输入已冻结 · 只读</span><span class="spacer"></span><button class="mini-btn" data-jump-dispatch>查看第 4 轮 →</button>'
    : prefill
      ? '<span class="hint">已在第 4 轮预填；发送后冻结</span><span class="spacer"></span><button class="mini-btn" data-cancel-prefill>取消派发</button>'
      : '<span class="hint">引用只读；回流请派发子代理</span><span class="spacer"></span><button class="mini-btn subagent-btn" data-dispatch>⇢ 作为子代理运行…</button>';
  return card(cls.join(' '), 40, 300, 320, 104, `
    <div class="node-head">
      <span class="chip accent">compiled context</span>
      ${headBadge}
      <span class="spacer"></span>
      <span class="chip">${esc(BRANCH.root.tokens)}</span>
    </div>
    <div class="node-body">
      <div class="headline">${esc(BRANCH.root.title)}</div>
      <div class="detail">${esc(BRANCH.root.detail)}</div>
      ${chips([{ text: BRANCH.root.ref, kind: 'accent' }])}
    </div>
    <div class="node-foot">${action}</div>
  `, 'data-inspect="branch"');
}

function branchFollowCard() {
  const dispatched = isDispatched();
  return card(`node conv ${dispatched ? 'is-dispatched' : ''}`, 40, 436, 320, 90, `
    <div class="node-head">
      <span class="chip accent">同一分支</span>
      <span class="spacer"></span>
      ${dispatched ? '<span class="chip lock">🔒 只读</span>' : '<span class="chip">可编辑</span>'}
    </div>
    <div class="node-body">
      <div class="headline">${esc(BRANCH.follow.title)}</div>
      <div class="detail">${esc(BRANCH.follow.detail)}</div>
    </div>
    <div class="node-foot"><span class="hint">${dispatched ? '随根节点一起冻结' : '派发时整条分支冻结'}</span></div>
  `, 'data-inspect="branch"');
}

function idlePendingCard(y) {
  return card('node turn is-pending', 28, y, 640, 170, `
    <div class="node-head">
      <span class="turn-no">#4</span>
      <span class="chip warm">待输入</span>
      <span class="spacer"></span>
      <span class="chip">${esc(SESSION.title)}</span>
    </div>
    <div class="node-body">
      <div class="headline">等待输入</div>
      <div class="detail">从左侧分支发起派发，或直接在这个会话里提问。</div>
      <div class="hint" style="margin-top:5px">派发入口在源分支上；它只在本轮预填一条带分支引用的指令。</div>
    </div>
    <div class="node-foot"><span class="hint">没有自动派发</span><span class="spacer"></span><button class="mini-btn" disabled>发送</button></div>
  `);
}

function pendingDispatchCard(turnNo, y, opts = {}) {
  const retry = opts.retry;
  const title = retry ? '重试：用子代理整理这两路口径的适用边界，并标注每条证据的来源。' : DISPATCH_TEXT;
  return card('node turn is-pending', 28, y, 640, retry ? 150 : 250, `
    <div class="node-head">
      <span class="turn-no">#${turnNo}</span>
      <span class="chip warm">待输入</span>
      <span class="spacer"></span>
      <span class="chip">回流目标 · ${esc(SESSION.title)}</span>
    </div>
    <div class="node-body">
      <textarea class="followup-input${retry ? ' is-compact' : ''}" data-dispatch-text>${esc(title)}</textarea>
      ${retry ? '' : `<button class="branch-ref-chip" data-inspect="branch">
        <span class="arrow">↗</span> 分支引用 · ${esc(BRANCH.root.title)}
      </button>`}
      <div class="hint" style="margin-top:4px">${retry
        ? `沿用分支引用 · ${esc(BRANCH.root.title)}；新运行不覆盖第 4 轮。`
        : '只发送引用，不发送 payload；子代理通过 get_canvas_branch 读取编译载荷。'}</div>
    </div>
    <div class="node-foot">
      <span class="hint">${retry ? '重试 = 新的 dispatch turn' : '发送后 B 与上游只读'}</span>
      <span class="spacer"></span>
      <button class="mini-btn" data-cancel-prefill>取消</button>
      <button class="send-btn" data-send-dispatch>发送</button>
    </div>
  `);
}

function retryAction() {
  return state.demo === 'retry'
    ? '<button class="mini-btn" disabled>重试已预填</button>'
    : '<button class="mini-btn primary" data-retry>重试（新运行）</button>';
}

function collapsedLine(status) {
  if (status === 'running') return '前台运行中；v1 无流式输出。';
  if (status === 'approval') return '等待审批；唯一入口是会话视图的 composer takeover。';
  if (status === 'completed') return RUN.summary;
  if (status === 'empty') return '已完成，但 tool_result 为空；可重试新运行。';
  return (RUN.errors[status] || STATUS_META[status].label).split('\n')[1] || STATUS_META[status].label;
}

function agentCard() {
  const status = currentStatus();
  const meta = STATUS_META[status];
  const runningLike = status === 'running' || status === 'approval';
  const collapsed = isCollapsed();
  const resultBlock = () => {
    if (collapsed) {
      return `<div class="agent-collapsed-line">${esc(collapsedLine(status))}</div>`;
    }
    if (status === 'running') {
      return `<div class="agent-result">
        <span class="tr-label">tool_use · ${esc(RUN.toolUseId)}</span>
        Agent 已发出，前台阻塞本轮；v1 不转发流式输出，完成时一次返回。
        <div class="result-meter"><span data-elapsed-meter>运行中 · ${fmtElapsed(state.elapsed)} / 上限 30:00</span><span class="track"><span class="fill"></span></span></div>
      </div>`;
    }
    if (status === 'approval') {
      return `<div class="agent-result">
        <span class="tr-label">tool_use · ${esc(RUN.toolUseId)}</span>
        子代理请求运行 <code>bash scripts/eval.sh</code>；等待审批后才继续。
      </div>
      <div class="approval-card">
        <div class="approval-head">⚠ 审批请求 · Bash <span class="spacer"></span><span class="chip warm">只读</span></div>
        <div class="approval-body"><code>bash scripts/eval.sh --split holdout</code><br>画布只显示记录；唯一回答入口是会话视图的 composer takeover。</div>
      </div>`;
    }
    if (status === 'completed') {
      return `<div class="agent-result">
        <span class="tr-label">tool_result · ${esc(RUN.usage)}</span>
        <b>${esc(RUN.summary)}</b>
        <pre class="agent-report">${esc(RUN.report)}</pre>
        ${chips([{ text: RUN.usage }, { text: RUN.tools }, { text: RUN.duration }])}
        <div class="hint" style="margin-top:4px">子代理的文件修改不随 redo / file rewind 回退。</div>
      </div>`;
    }
    if (status === 'empty') {
      return `<div class="agent-result">
        <span class="tr-label">tool_result · 空</span>
        <b>子代理返回了空结果。</b> dispatch turn 仍保留；这是这一轮的原生 tool_result。
        <div class="hint" style="margin-top:4px">重试会创建新的运行，不覆盖这次 tool_result。</div>
      </div>`;
    }
    return `<div class="agent-result is-error">
      <span class="tr-label">tool_result · is_error</span>
      <b>${esc(meta.label)}</b>
      <pre class="agent-report">${esc(RUN.errors[status] || '')}</pre>
      <div class="hint" style="margin-top:4px">无自动重试；重试会新建一次运行，并保留这次失败记录。</div>
    </div>`;
  };
  const actions = [];
  if (collapsed) {
    actions.push('<button class="mini-btn primary" data-expand>展开</button>');
    actions.push('<button class="mini-btn" data-inspect="run">运行记录</button>');
  } else {
    if (status === 'running') actions.push('<button class="mini-btn danger" data-cancel-run>取消运行</button>');
    if (status === 'approval') actions.push('<button class="mini-btn primary" data-resolve-approval>去会话处理</button>');
    if (status === 'approval') actions.push('<button class="mini-btn" data-inspect="approval">审批记录</button>');
    if (status === 'completed') actions.push('<button class="mini-btn primary" data-inspect="result">查看完整结果</button>');
    if (status === 'completed') actions.push('<button class="mini-btn" data-inspect="sidechain">子代理轨迹</button>');
    if (status === 'empty') actions.push(retryAction());
    if (isTerminalStatus(status) && status !== 'completed' && status !== 'empty') actions.push(retryAction());
    actions.push('<button class="mini-btn" data-inspect="run">运行记录</button>');
    actions.push('<button class="mini-btn" data-collapse>折叠</button>');
  }
  const footHint = collapsed
    ? '结果已折叠；记录保留在 dispatch turn'
    : status === 'completed' ? '同一轮的原生 tool_result' : 'dispatch turn · 普通轮次';
  return `<div class="agent-card state-card-${meta.cls}" data-inspect="run">
    <div class="agent-head">
      <span class="agent-icon">◆</span>
      <span class="agent-name">Agent · canvas-subagent</span>
      ${runningLike ? '<span class="spinner"></span>' : ''}
      <span class="agent-state state-${meta.cls}">${esc(meta.label)}</span>
      ${collapsed ? '<span class="chip gray">已折叠</span>' : ''}
      <span class="spacer"></span>
      ${runningLike ? `<span class="agent-time" data-elapsed>${fmtElapsed(state.elapsed)}</span>` : `<span class="agent-time">${esc(RUN.duration)}</span>`}
    </div>
    ${collapsed ? '' : '<div class="agent-desc">整理两路口径的适用边界与证据来源</div>'}
    ${collapsed ? '' : '<div class="agent-meta">零上下文 · 只读 get_canvas_branch · 前台运行</div>'}
    ${resultBlock()}
    <div class="agent-foot">
      <span class="hint">${footHint}</span>
      <span class="spacer"></span>
      ${actions.join('')}
    </div>
  </div>`;
}

function dispatchTurnCard() {
  const h = dispatchHeight();
  const status = currentStatus();
  const badge = isCollapsed()
    ? '<span class="chip gray">已折叠</span>'
    : `<span class="chip ${STATUS_META[status]?.chip || ''}">${esc(STATUS_META[status]?.label || '')}</span>`;
  return card(`node turn ${state.highlight ? 'highlight-flash' : ''}`, 28, 330, 640, h, `
    <div class="node-head">
      <span class="turn-no">#4</span>
      <span class="chip">已发送</span>
      <span class="spacer"></span>
      ${badge}
    </div>
    <div class="node-body">
      <div class="dispatch-msg">
        <div class="msg-label">你 · 第 4 轮</div>
        <div class="msg-text">${esc(DISPATCH_TEXT)}</div>
        <button class="branch-ref-chip" data-inspect="dispatch"><span class="arrow">↗</span> 分支引用 · ${esc(BRANCH.root.title)}</button>
        <div class="hint" style="margin-top:3px">只发引用，不发 payload。</div>
      </div>
      ${agentCard()}
    </div>
    <div class="node-foot">
      <span class="hint">dispatch turn · 普通轮次 · 结果就在本轮</span>
      <span class="spacer"></span>
    </div>
  `, 'data-inspect="run"');
}

/* ---------- frame ---------- */

function frameHead() {
  const status = currentStatus();
  let statusHtml = `${dot('idle')}<span class="frame-meta">空闲</span>`;
  if (status === 'running') statusHtml = `${dot('running')}<span class="frame-meta">运行中</span>`;
  if (status === 'approval') statusHtml = `${dot('waiting')}<span class="frame-meta">待审批</span>`;
  if (status === 'completed') statusHtml = `${dot('running')}<span class="frame-meta">已完成 · 结果在第 4 轮</span>`;
  if (status === 'empty') statusHtml = `${dot('waiting')}<span class="frame-meta">已完成 · 空结果</span>`;
  if (status === 'failed') statusHtml = `${dot('error')}<span class="frame-meta">失败</span>`;
  if (status === 'permission') statusHtml = `${dot('error')}<span class="frame-meta">权限拒绝</span>`;
  if (status === 'timeout') statusHtml = `${dot('error')}<span class="frame-meta">已超时</span>`;
  if (status === 'cancelled') statusHtml = `${dot('idle')}<span class="frame-meta">已取消</span>`;
  return `<div class="frame-head">
      <span class="frame-title">${esc(SESSION.title)}</span>
      ${statusHtml}
      <span class="spacer"></span>
      <span class="frame-meta">${esc(SESSION.meta)}</span>
    </div>
    <div class="frame-sub">
      <span class="frame-meta">${esc(SESSION.provider)} · ${esc(SESSION.cwd)} · ${esc(SESSION.origin)}</span>
      <span class="spacer"></span>
      <span class="chip">live 会话</span>
    </div>`;
}

function frameS() {
  const dispatched = isDispatched();
  const t2 = turnCard(TURNS.t2, 28, 146, 640, 84, {
    readonly: dispatched,
    badge: dispatched ? '派发输入 · 只读' : '',
    badgeKind: 'subagent',
  });
  const t1 = turnCard(TURNS.t1, 28, 60, 640, 76);
  const t3 = turnCard(TURNS.t3, 28, 238, 640, 80);
  const turn4 = state.demo === 'idle'
    ? idlePendingCard(330)
    : state.demo === 'prefill'
      ? pendingDispatchCard(4, 330)
      : dispatchTurnCard();
  const retryTurn = hasRetryPending() ? pendingDispatchCard(5, 716, { retry: true }) : '';
  // The frame hugs its last turn: short states do not leave a tall empty box,
  // and the retry card stays above the fixed prototype bar at 1800x1200.
  const contentBottom = hasRetryPending() ? 716 + 150 : 330 + dispatchHeight();
  const frameH = contentBottom - 24 + 32;
  return `<div class="frame s1" style="left:450px;top:24px;width:740px;height:${frameH}px" data-session-group="s1">
    ${frameHead()}
    <div class="frame-body">
      ${t1}${t2}${t3}${turn4}${retryTurn}
    </div>
  </div>`;
}

/* ---------- edges ---------- */

function branchEdge() {
  // Same-branch continuation: solid, exactly the #4/#13 grammar.
  return `<path class="edge-path edge-cont" d="M200,405 L200,430" marker-end="url(#arrow-cont)"></path>`;
}

function refEdge() {
  const dispatched = isDispatched();
  return `<path class="edge-path edge-ref${dispatched ? ' is-frozen' : ''}${state.selectedEdge === 'ref' ? ' is-selected' : ''}"
    data-edge="ref" d="M478,188 C432,188 420,270 360,340" marker-end="url(#arrow-${dispatched ? 'frozen' : 'cross'})"></path>`;
}

function renderSvg() {
  return `<svg class="edges" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    ${branchEdge()}
    ${refEdge()}
  </svg>`;
}

function renderEdgeChip() {
  if (state.selectedEdge !== 'ref') return '';
  return `<div class="edge-chip" style="left:424px;top:270px">
    <span class="ec-kind">引用</span>
    <span>${isDispatched() ? '已冻结 · 派发输入只读' : '单轮 · 只读'}</span>
    <span class="ec-actions">
      <button data-inspect="branch">查看分支</button>
      ${isDispatched() ? '<span class="ec-frozen">🔒 已冻结</span>' : ''}
    </span>
  </div>`;
}

/* ---------- banner ---------- */

function renderBanner() {
  const el = document.getElementById('statusBanner');
  const set = (cls, title, body, action = '') => {
    el.hidden = false;
    el.className = `status-banner is-${cls}`;
    el.innerHTML = `<b>${title}</b><span>${body}</span>${action}`;
  };
  const status = currentStatus();
  if (state.demo === 'idle') { el.hidden = true; return; }
  if (state.demo === 'prefill') {
    set('info', '已预填派发指令', '第 4 轮只带分支引用，不带 payload；发送后源分支与上游一起冻结。', '<button class="banner-btn" data-send-dispatch>发送</button>');
    return;
  }
  if (state.demo === 'running') {
    set('info', '子代理运行中', '前台阻塞本轮；v1 无流式输出，完成时以原生 tool_result 一次返回。', '<button class="banner-btn" data-cancel-run>取消运行</button>');
    return;
  }
  if (state.demo === 'approval') {
    set('warn', '子代理等待审批', '画布只读：唯一回答入口是会话视图的 composer takeover。', '<button class="banner-btn" data-resolve-approval>去会话处理</button>');
    return;
  }
  if (state.demo === 'completed') {
    set('ok', '结果已回到第 4 轮', '原生 tool_result 显示在第 4 轮的 Agent 卡片里；画布没有结果 child，也没有返回轨道。', '<button class="banner-btn" data-inspect="result">查看结果</button>');
    return;
  }
  if (state.demo === 'empty') {
    set('warn', '子代理返回空结果', '运行状态是 completed，但 tool_result 为空；可重试新运行。', '<button class="banner-btn" data-retry>重试</button>');
    return;
  }
  if (state.demo === 'collapsed') {
    set('ok', '结果已折叠', 'Agent 卡片折叠；tool_result 与运行记录都保留在第 4 轮。', '<button class="banner-btn" data-expand>展开</button>');
    return;
  }
  if (state.demo === 'retry') {
    set('info', '重试已预填', '第 5 轮已预填重试指令；发送会创建新的运行，不覆盖第 4 轮的 tool_result。', '<button class="banner-btn" data-send-dispatch>发送重试</button>');
    return;
  }
  if (status === 'cancelled') {
    set('info', '运行已取消', 'dispatch turn 保留；已产生的子代理轨迹保留，重试是新的运行。', '<button class="banner-btn" data-retry>重试</button>');
    return;
  }
  if (status === 'failed' || status === 'permission' || status === 'timeout') {
    const body = status === 'permission'
      ? '子代理的工具权限被拒绝，运行以失败结束；审批记录保留。'
      : status === 'timeout'
        ? '运行超过 30:00 上限，host 已停止任务；没有自动重试。'
        : '子代理运行失败；dispatch turn 与错误记录保留，没有自动重试。';
    set('error', STATUS_META[status].label, body, '<button class="banner-btn" data-retry>重试</button>');
    return;
  }
  el.hidden = true;
}

/* ---------- inspector ---------- */

function inspectorData() {
  if (!state.inspector) return null;
  const status = currentStatus();
  if (state.inspector === 'result') {
    const reported = status === 'completed' || status === 'empty';
    return {
      title: '子代理结果',
      sub: `第 4 轮 tool_result · 显示在 Agent 卡片内`,
      chips: [STATUS_META[status].label, RUN.id, `第 ${state.runNo} 次运行`],
      body: [
        `status: ${status}`,
        `run: ${RUN.id}`,
        `parent session: ${SESSION.title}`,
        `source branch: ${BRANCH.root.title}`,
        `provider agent: canvas-subagent`,
        `tool_use: ${RUN.toolUseId}`,
        `duration: ${RUN.duration}`,
        `usage: ${reported ? RUN.usage : '未上报'}`,
        `sidechain: ${RUN.sidechain}`,
        '',
        '--- final report ---',
        status === 'empty' ? '（空）' : RUN.report,
        '',
        '--- notes ---',
        '结果以原生 tool_result 回到同一 dispatch turn；不可编辑或拒绝。',
        '画布不生成独立结果卡：结果就在这一轮的 Agent 卡片里；记录属于源分支。',
        '子代理的文件修改不随 redo / file rewind 回退。',
        '画布只存 subagentRunId 与展示状态；用量只用 provider 上报值，不估算。',
      ].join('\n'),
      note: '完整轨迹与工具活动复用 #11 的轮次详情层级；画布不复制 transcript。',
      actions: '<button class="mini-btn" data-inspect="sidechain">子代理轨迹</button><button class="mini-btn" data-open-session>在会话中打开</button>',
    };
  }
  if (state.inspector === 'sidechain') {
    return {
      title: '子代理轨迹',
      sub: `${RUN.sidechain} · 只读 sidechain`,
      chips: ['只读', '不进入 S 历史', '3 次工具调用'],
      body: [
        '[user] 用子代理整理这两路口径的适用边界，并标注每条证据的来源。',
        '[assistant] 我先读取分支的编译载荷。',
        '[tool] get_canvas_branch(branchId) → 3.1k tok',
        '[tool] Read(~/research/agent-memory/eval/notes.md)',
        `[tool] Grep("段落召回", ~/research/agent-memory)`,
        '',
        '[assistant]',
        RUN.report,
        '',
        '--- usage ---',
        `${RUN.usage} · 3 次工具调用`,
        '',
        '--- files ---',
        '子代理的写操作不在主对话 checkpoint 范围；redo / file rewind 不会撤销。',
      ].join('\n'),
      note: '画布不复制 sidechain；此面板模拟 #11 的只读轮次详情/工具活动视图入口。',
      actions: '<button class="mini-btn" data-inspect="result">返回结果</button>',
    };
  }
  if (state.inspector === 'run') {
    return {
      title: '运行记录',
      sub: 'host registry 权威 · 画布只存 id 与展示状态',
      chips: [STATUS_META[status].label, RUN.id, `第 ${state.runNo} 次`],
      body: [
        `id: ${RUN.id}`,
        `parentSessionId: ${SESSION.id}`,
        `sourceBranchNodeId: branch_两路口径`,
        `providerAgentId: ${RUN.agentId}`,
        `toolUseId: ${RUN.toolUseId}`,
        `status: ${status}`,
        `startedAt: ${RUN.started}`,
        `endedAt: ${isTerminalStatus(status) ? RUN.ended : '—'}`,
        `duration: ${isTerminalStatus(status) ? RUN.duration : fmtElapsed(state.elapsed)}`,
        `usage: ${status === 'completed' ? RUN.usage : '未上报'}`,
        `sidechainPath: ${RUN.sidechain}`,
        `error: ${RUN.errors[status] || '—'}`,
        '',
        '--- display state on canvas ---',
        `subagentRunId: ${RUN.id}`,
        `attachedTo: dispatch turn #4`,
        `expanded: ${!isCollapsed()}`,
        `resultChild: none`,
      ].join('\n'),
      note: '重启后 running 记录按 dispatch turn 对账；未完成标 interrupted，可重试。',
      actions: '<button class="mini-btn" data-inspect="result">结果概览</button><button class="mini-btn" data-inspect="sidechain">子代理轨迹</button>',
    };
  }
  if (state.inspector === 'branch') {
    return {
      title: '源分支 · compiled context',
      sub: `${BRANCH.root.title} · 只读引用`,
      chips: [BRANCH.root.tokens, '引用 #2', isDispatched() ? '已派发 · 只读' : '可派发'],
      body: [
        `branch: ${BRANCH.root.title}`,
        `root: ${BRANCH.root.detail}`,
        `follow-up: ${BRANCH.follow.title}`,
        '',
        '--- what the subagent reads ---',
        'get_canvas_branch(branchId) → 逐字节编译载荷',
        '（payload 不进 S 的历史；模型不能改写它）',
        '',
        '--- freeze ---',
        isDispatched()
          ? '派发后根节点、追问链与上游引用只读；改内容要新建分支。'
          : '未派发；可以编辑。派发后整条分支冻结。',
      ].join('\n'),
      note: '引用边来自 S #2；派发后边与源轮一起进入只读。结果在 S 第 4 轮，不挂在分支下。',
      actions: isDispatched() ? '' : '<button class="mini-btn subagent-btn" data-dispatch>作为子代理运行…</button>',
    };
  }
  if (state.inspector === 'dispatch') {
    return {
      title: 'dispatch turn 发送了什么',
      sub: '第 4 轮 · 只有分支引用，没有 payload',
      chips: ['原生轮次', '无 payload', RUN.toolUseId],
      body: [
        'user message:',
        DISPATCH_TEXT,
        '',
        '[branch reference]',
        `${BRANCH.root.title} · branch_两路口径`,
        '',
        'assistant:',
        'Agent({ subagent_type: "canvas-subagent", description: "整理两路口径的适用边界与证据来源" })',
        '',
        '为什么不是 payload：',
        '载荷进入 S 历史后，模型可以改写或转述它；引用让子代理自己读取逐字节编译结果。',
      ].join('\n'),
      note: '审批冒泡到 S 的会话视图；画布只显示只读记录。',
      actions: '<button class="mini-btn" data-inspect="result">查看结果</button>',
    };
  }
  if (state.inspector === 'approval') {
    return {
      title: '审批请求 · Bash',
      sub: 'dispatch turn #4 · 只读记录',
      chips: ['等待审批', '画布只读', 'composer takeover 是唯一入口'],
      body: [
        'requester: canvas-subagent',
        'tool: Bash',
        'input: bash scripts/eval.sh --split holdout',
        'policy: ask',
        'status: pending',
        '',
        '画布上不提供允许 / 拒绝按钮；',
        '请到会话视图的 composer takeover 处理。',
        '处理结果作为审计记录保留在 dispatch turn。',
      ].join('\n'),
      note: '与 #11 一致：画布只给“去会话处理”，不承载审批决策。',
      actions: '<button class="mini-btn primary" data-resolve-approval>去会话处理</button>',
    };
  }
  if (state.inspector === 'history') {
    const lines = state.history.length
      ? state.history.map((r) => `#${r.no} · ${STATUS_META[r.status].label} · ${r.duration || '—'}`)
      : ['（无历史运行）'];
    return {
      title: '运行历史',
      sub: `源分支「${BRANCH.root.title}」`,
      chips: [`${state.history.length} 次历史`, `当前第 ${state.runNo} 次`],
      body: lines.join('\n') + '\n\n当前结果在第 4 轮的 Agent 卡片；重试不会覆盖旧 tool_result。',
      note: '历史记录在 host registry；画布只显示当前 run 与历史计数。',
      actions: '<button class="mini-btn" data-inspect="result">返回结果</button>',
    };
  }
  return null;
}

function renderInspector() {
  const d = inspectorData();
  if (!d) return '';
  return `<aside class="inspector" role="dialog" aria-label="详情">
    <div class="inspector-head">
      <div><div class="inspector-title">${esc(d.title)}</div><div class="inspector-sub">${esc(d.sub)}</div></div>
      <span class="spacer"></span>
      <button class="sheet-close" data-close aria-label="关闭">×</button>
    </div>
    <div class="inspector-chips">${d.chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>
    ${d.actions ? `<div class="inspector-actions">${d.actions}</div>` : ''}
    <div class="inspector-body"><pre>${esc(d.body)}</pre></div>
    <div class="inspector-foot">${esc(d.note)}</div>
  </aside>`;
}

/* ---------- chrome ---------- */

function renderLegend() {
  document.getElementById('legend').innerHTML = `
    <span class="legend-item"><span class="lg-line solid"></span>续接 / 分支</span>
    <span class="legend-item"><span class="lg-line dashed"></span>单轮引用</span>
    <span class="legend-item"><span class="lg-line dotted"></span>全文 / 注入</span>
  `;
}

function renderSidebar() {
  const status = currentStatus();
  const rows = SIDE_SESSIONS.map((s) => {
    const isS1 = s.id === 's1';
    const active = isS1 && !!status;
    const approval = isS1 && status === 'approval';
    const bad = isS1 && ['failed', 'permission', 'timeout'].includes(status);
    const sideStatus = !active
      ? ''
      : approval
        ? '<span class="side-tag is-approval">待审批</span>'
        : `<span class="side-tag ${bad ? 'is-error' : ''}">${statusShort(status)}</span>`;
    return `<div class="side-row ${s.canvas ? 'is-on-canvas' : ''} ${approval ? 'is-approval' : ''}">
      <div class="side-title">${esc(s.title)}</div>
      <div class="side-meta">${esc(s.meta)}${s.canvas ? '<span class="side-tag">画布</span>' : ''}${s.archived ? '<span class="side-tag">只读</span>' : ''}${sideStatus}</div>
    </div>`;
  }).join('');
  document.getElementById('sidebarList').innerHTML = rows;
}

function renderProtoChrome() {
  document.getElementById('protoStates').innerHTML = STATES.map((s) =>
    `<button class="proto-state ${state.demo === s.key ? 'is-on' : ''}" data-state="${s.key}">${s.label}</button>`
  ).join('');
  document.getElementById('canvasSub').textContent = isDispatched()
    ? '派发轮在会话里；结果就是该轮的 tool_result'
    : state.demo === 'prefill'
      ? '已预填 dispatch 指令；发送前源分支仍可编辑'
      : '从源分支发起派发；会话视图是唯一写入口';
}

/* ---------- render ---------- */

function render() {
  world.innerHTML = renderSvg() + `
    ${frameS()}
    ${branchRootCard()}
    ${branchFollowCard()}
    ${renderEdgeChip()}
  `;
  overlayRoot.innerHTML = renderInspector();
  renderBanner();
  renderLegend();
  renderSidebar();
  renderProtoChrome();
}

function startTimer() {
  clearInterval(timer);
  if (!['running', 'approval'].includes(state.demo)) return;
  timer = setInterval(() => {
    state.elapsed += 1;
    document.querySelectorAll('[data-elapsed]').forEach((el) => {
      el.textContent = fmtElapsed(state.elapsed);
    });
    const meter = document.querySelector('[data-elapsed-meter]');
    if (meter) meter.textContent = `运行中 · ${fmtElapsed(state.elapsed)} / 上限 30:00`;
  }, 1000);
}

/* ---------- actions ---------- */

function syncUrl() {
  const url = new URL(location.href);
  if (state.demo === 'idle') url.searchParams.delete('state');
  else url.searchParams.set('state', state.demo);
  history.replaceState(null, '', url);
}

function setDemo(demo) {
  if (!STATE_KEYS.includes(demo)) demo = 'idle';
  clearInterval(timer);
  initialDemo = demo;
  resetState();
  syncUrl();
  render();
  startTimer();
}


function goSend() {
  const fromRetry = state.demo === 'retry';
  const history = state.history.slice();
  const runNo = state.runNo;
  if (fromRetry) history.push({ no: runNo, status: state.retryFrom || 'failed', duration: RUN.duration });
  state.demo = 'running';
  state.collapsed = false;
  state.history = history;
  state.runNo = fromRetry ? runNo + 1 : 1;
  state.elapsed = 0;
  initialDemo = 'running';
  syncUrl();
  render();
  startTimer();
  toast(fromRetry ? '已发送重试：这是新的运行，旧 tool_result 保留。' : '已发送。子代理在前台运行；源分支与上游已冻结。', 'ok');
}

function goRetry() {
  const from = currentStatus();
  state.retryFrom = from;
  state.demo = 'retry';
  state.collapsed = false;
  state.elapsed = 0;
  initialDemo = 'retry';
  state.inspector = null;
  syncUrl();
  render();
  toast('已预填重试指令。发送后会创建新的运行；画布不自动重试。', 'warn');
}

function goCollapse() {
  state.collapsed = true;
  state.inspector = null;
  syncUrl();
  render();
  toast('已折叠 Agent 卡片；tool_result 与运行记录仍保留在第 4 轮。', 'ok');
}

function goExpand() {
  state.collapsed = false;
  if (state.demo === 'collapsed') { state.demo = 'completed'; initialDemo = 'completed'; }
  syncUrl();
  render();
  toast('已展开 Agent 卡片；结果就是第 4 轮的 tool_result。', 'ok');
}

function flashDispatch(message) {
  state.highlight = true;
  state.inspector = null;
  render();
  const target = document.querySelector('.frame.s1');
  if (target) target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
  toast(message, 'ok');
  clearTimeout(flashDispatch._t);
  flashDispatch._t = setTimeout(() => {
    state.highlight = false;
    render();
  }, 1600);
}

function openInSession() {
  flashDispatch('已定位到「检索策略评估」第 4 轮的 Agent 调用。');
}

function jumpToDispatch() {
  flashDispatch('已定位到第 4 轮：结果就在这一轮的 Agent 卡片里。');
}

function resolveApproval() {
  toast('画布只读：请到会话视图的 composer takeover 处理审批；处理结果会保留在 dispatch turn。', 'warn');
}

/* ---------- events ---------- */

document.addEventListener('input', (e) => {
  if (e.target.matches('[data-dispatch-text]')) {
    e.target.dataset.value = e.target.value;
  }
});

document.addEventListener('click', (e) => {
  const t = e.target;

  if (t.closest('#resetBtn')) { setDemo('idle'); return; }
  const stateBtn = t.closest('[data-state]');
  if (stateBtn) { setDemo(stateBtn.dataset.state); return; }

  const btn = t.closest('button');
  if (btn) {
    if (btn.matches('[data-dispatch]')) {
      setDemo('prefill');
      toast('已在第 4 轮预填派发指令；发送前源分支仍可编辑。', 'ok');
      return;
    }
    if (btn.matches('[data-cancel-prefill]')) { setDemo('idle'); toast('已取消派发预填；源分支保持可编辑。'); return; }
    if (btn.matches('[data-send-dispatch]')) { goSend(); return; }
    if (btn.matches('[data-cancel-run]')) { setDemo('cancelled'); toast('运行已取消；dispatch turn 与已有轨迹保留。', 'warn'); return; }
    if (btn.matches('[data-retry]')) { goRetry(); return; }
    if (btn.matches('[data-collapse]')) { goCollapse(); return; }
    if (btn.matches('[data-expand]')) { goExpand(); return; }
    if (btn.matches('[data-jump-dispatch]')) { jumpToDispatch(); return; }
    if (btn.matches('[data-open-session]')) { openInSession(); return; }
    if (btn.matches('[data-resolve-approval]')) { resolveApproval(); return; }
    if (btn.matches('[data-close]')) { state.inspector = null; render(); return; }
    if (btn.matches('[data-inspect]')) {
      state.inspector = btn.dataset.inspect;
      render();
      return;
    }
    return;
  }
  if (t.closest('textarea, input')) return;

  const inspectEl = t.closest('[data-inspect]');
  if (inspectEl) {
    state.inspector = inspectEl.dataset.inspect;
    state.selectedEdge = null;
    render();
    return;
  }

  const edgeEl = t.closest('[data-edge]');
  if (edgeEl) {
    state.selectedEdge = state.selectedEdge === edgeEl.dataset.edge ? null : edgeEl.dataset.edge;
    state.inspector = null;
    render();
    return;
  }

  if (t.closest('.edge-chip') || t.closest('.inspector')) return;

  if (!t.closest('.node')) {
    state.inspector = null;
    state.selectedEdge = null;
    render();
  }
});

/* ---------- boot ---------- */

resetState();
render();
startTimer();
