/* PROTOTYPE — fake data + demo state. Ticket #12. Not production code.
   No provider writes, no persistence: everything resets on scenario switch. */

const CURRENT_CANVAS = { id: 'canvas-main', name: '研究台' };
const OTHER_CANVASES = [{ id: 'canvas-lit', name: '文献综述' }];

const WORKSPACES = [
  { id: 'research', name: '研究', path: '~/research/agent-memory' },
  { id: 'audit', name: '工作', path: '~/work/audit-2026' },
];

const BASE_SESSIONS = {
  s0: {
    id: 's0', ws: 'research', title: '检索策略 · 初版', turns: 9, updated: '3 天前',
    origin: 'created', home: null, parent: null, locked: null, diverged: null,
    running: false, sample: 'research',
  },
  s1: {
    id: 's1', ws: 'audit', title: '审计数据清洗', turns: 14, updated: '12 分钟前',
    origin: 'created', home: null, parent: null, locked: null, diverged: null,
    running: false, sample: 'audit',
  },
  s2: {
    id: 's2', ws: 'research', title: '检索策略 · 消融实验', turns: 6, updated: '1 小时前',
    origin: 'created', home: null, parent: 's0', locked: null, diverged: null,
    running: false, sample: 'research',
  },
  s3: {
    id: 's3', ws: 'research', title: '文献综述 · 初稿', turns: 21, updated: '昨天',
    origin: 'created', home: 'canvas-lit', parent: null, locked: null, diverged: null,
    running: false, sample: 'research',
  },
  s4: {
    id: 's4', ws: 'audit', title: '指标复核', turns: 3, updated: '正在运行',
    origin: 'created', home: null, parent: null, locked: null, diverged: null,
    running: true, sample: 'audit',
  },
  s5: {
    id: 's5', ws: 'audit', title: '旧版清洗脚本', turns: 11, updated: '2 天前',
    origin: 'imported', home: null, parent: null,
    locked: { reason: 'source-busy' }, diverged: null, running: false,
    source: { provider: '外部 CLI', providerSessionId: 'cli-7f21', generation: 1 },
    sample: 'audit',
  },
  s8: {
    id: 's8', ws: 'research', title: '实验记录 · 3 月', turns: 5, updated: '昨天',
    origin: 'created', home: 'canvas-main', parent: null, locked: null, diverged: null,
    running: false, sample: 'research',
  },
};

const BASE_EXTERNAL = {
  e1: {
    id: 'e1', ws: 'audit', title: '审计汇报提纲', messages: 24, updated: '2 小时前',
    idle: 'confirmed', imported: null, workspaceRegistered: true, diverged: false,
  },
  e2: {
    id: 'e2', ws: 'research', title: '检索策略 · 外部实验', messages: 18, updated: '5 小时前',
    idle: 'busy', imported: null, workspaceRegistered: true, diverged: false,
  },
  e3: {
    id: 'e3', ws: 'audit', title: '审计脚本草稿', messages: 9, updated: '1 天前',
    idle: 'confirmed', imported: { sessionId: 's5', generation: 1 },
    workspaceRegistered: true, diverged: false,
  },
  e4: {
    id: 'e4', ws: '', title: '临时摘要 · 未注册目录', messages: 3, updated: '2 天前',
    idle: 'unknown', imported: null, workspaceRegistered: false, diverged: false,
  },
};

const EXTERNAL_ORDER = ['e1', 'e2', 'e3', 'e4'];

const TURN_SAMPLES = {
  research: [
    ['检索策略：先宽后窄', '先用三组同义词扩展召回，再按引用密度收敛。'],
    ['消融：去掉会议过滤', '召回 +18%，但新增噪声集中在预印本。'],
    ['把过滤项做成可配置图层', '默认保留会议 + 期刊，预印本按需开启。'],
  ],
  audit: [
    ['清洗 2026 Q1 审计流水', '金额统一到分，保留原始值与换算依据。'],
    ['定位 1,284 条金额精度异常', '按交易日汇率回算，异常集中在跨境报销。'],
    ['生成复核清单', '按异常类型分组，附 12 条抽样证据。'],
  ],
};

const BASE_FRAMES = [
  {
    id: 'f-s8', sessionId: 's8', title: '实验记录 · 3 月', kind: 'owned',
    x: 64, y: 72, meta: '5 轮 · 昨天',
  },
  {
    id: 'f-note', sessionId: null, title: '研究笔记', kind: 'native',
    x: 432, y: 148, meta: '画布对话 · 2 个节点',
    turns: [
      ['文献图谱的三类关系', '比较 / 引用 / 冲突；参考边按语义着色。'],
      ['下一步：把引用边做成可折叠图层', '先固定颜色语义，再考虑密度。'],
    ],
  },
];

const VARIANTS = [
  { id: 'A', label: 'A · 更多菜单 + 拖拽（选用）' },
  { id: 'B', label: 'B · 命令面板（未选）' },
  { id: 'C', label: 'C · 侧栏多选（未选）' },
];

const SCENARIOS = [
  { id: 'normal', label: '正常' },
  { id: 'bound', label: '已绑定' },
  { id: 'locked', label: '锁定' },
  { id: 'divergence', label: '分叉' },
];

let state = null;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (v = '') => String(v).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const icon = (name, cls = '') =>
  `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

function canvasName(id) {
  if (id === CURRENT_CANVAS.id) return CURRENT_CANVAS.name;
  return OTHER_CANVASES.find(c => c.id === id)?.name || '未知画布';
}

function wsName(id) {
  return WORKSPACES.find(w => w.id === id)?.name || '未注册工作区';
}

function wsPath(id) {
  return WORKSPACES.find(w => w.id === id)?.path || '—';
}

function resetWork(variant = 'A', scenario = 'normal') {
  state = {
    variant,
    scenario,
    sessions: structuredClone(BASE_SESSIONS),
    external: structuredClone(BASE_EXTERNAL),
    wsSessions: {
      research: ['s0', 's2', 's3', 's8'],
      audit: ['s1', 's4', 's5'],
    },
    frames: structuredClone(BASE_FRAMES),
    frameSeq: 0,
    dialog: null,
    menu: null,
    selectMode: false,
    selected: new Set(),
    query: '',
    dragSession: null,
    dropHint: false,
  };
  applyScenario();
}

function applyScenario() {
  if (state.scenario === 'bound') {
    state.sessions.s2.home = CURRENT_CANVAS.id;
    state.sessions.s0.home = 'canvas-lit';
  }
  if (state.scenario === 'locked') {
    state.sessions.s1.locked = { reason: 'unconfirmed' };
    state.sessions.s5.locked = { reason: 'source-busy' };
    state.external.e1.idle = 'busy';
  }
  if (state.scenario === 'divergence') {
    state.sessions.s5.locked = null;
    state.sessions.s5.diverged = { sourceLeaf: 'cli-7f21·L31', ourAnchor: 'cli-7f21·L26' };
    state.external.e3.diverged = true;
  }
}

function sessionState(id) {
  const s = state.sessions[id];
  if (!s) return { key: 'missing', label: '不存在', tone: 'fail' };
  if (s.home === CURRENT_CANVAS.id) {
    return { key: 'on-canvas', label: '已在当前画布', tone: 'ok', home: s.home };
  }
  if (s.home) {
    return { key: 'home-elsewhere', label: `归属「${canvasName(s.home)}」`, tone: 'warn', home: s.home };
  }
  if (s.diverged) return { key: 'diverged', label: '源会话已更新', tone: 'warn' };
  if (s.locked) return { key: 'locked', label: '只读快照', tone: 'warn' };
  if (s.running) return { key: 'running', label: '运行中', tone: 'ok' };
  return { key: 'ready', label: '可导入', tone: 'idle' };
}

function externalState(ext) {
  if (ext.workspaceRegistered === false) {
    return { key: 'blocked', label: '工作区未注册', tone: 'fail' };
  }
  if (ext.imported) {
    const gen = ext.imported.generation;
    if (ext.diverged) return { key: 'diverged', label: `已导入 g${gen} · 有新增轮次`, tone: 'warn' };
    return { key: 'imported', label: `已导入 g${gen}`, tone: 'ok' };
  }
  if (ext.idle === 'confirmed') return { key: 'ready', label: '可导入', tone: 'idle' };
  if (ext.idle === 'busy') return { key: 'busy', label: '可能仍在写入', tone: 'warn' };
  return { key: 'unknown', label: '无法确认空闲', tone: 'warn' };
}

function externalIdle(ext) {
  if (ext.idle === 'confirmed') return '空闲 · 已确认';
  if (ext.idle === 'busy') return '可能仍在写入';
  return '无法确认空闲';
}

function ancestorChain(id) {
  const chain = [];
  const seen = new Set([id]);
  let current = state.sessions[id];
  while (current && current.parent) {
    const parent = state.sessions[current.parent];
    if (!parent || seen.has(parent.id)) break;
    chain.unshift(parent);
    seen.add(parent.id);
    current = parent;
  }
  return chain;
}

function generationOf(session) {
  return session?.source?.generation || session?.imported?.generation || 1;
}

function turnsFor(session) {
  return TURN_SAMPLES[session.sample] || TURN_SAMPLES.research;
}

function externalList() {
  return EXTERNAL_ORDER.map(id => state.external[id]).filter(Boolean);
}
