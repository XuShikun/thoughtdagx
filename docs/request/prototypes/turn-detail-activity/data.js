/* PROTOTYPE, throwaway. Ticket #11 — data layer.
   Local fixture data only; nothing calls the host. */

/* ---------- tiny helpers ---------- */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function md(text) {
  return String(text).split(/\n{2,}/).map((para) => {
    let x = esc(para);
    x = x.replace(/`([^`]+)`/g, '<code>$1</code>');
    x = x.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    x = x.replace(/\n/g, '<br>');
    return '<p>' + x + '</p>';
  }).join('');
}

const fmtTok = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
const fmtCost = (n) => '$' + n.toFixed(3);
const fmtMs = (ms) => {
  if (ms == null) return '';
  if (ms < 1000) return ms + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1) + 's';
  return Math.floor(ms / 60000) + 'm' + Math.round((ms % 60000) / 1000) + 's';
};
const byId = (sel) => document.querySelector(sel);
const nowStamp = () => {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
};

const STATUS = {
  done: { label: '已完成', cls: 'is-done', dot: 'dot-idle' },
  running: { label: '运行中', cls: 'is-run', dot: 'dot-run' },
  waiting: { label: '等待审批', cls: 'is-wait', dot: 'dot-wait' },
  error: { label: '失败', cls: 'is-error', dot: 'dot-wait' },
  stopped: { label: '已停止', cls: 'is-error', dot: 'dot-idle' },
};
const statusOf = (turn) => (turn.locked
  ? { label: '只读', cls: 'is-lock', dot: 'dot-idle' }
  : (STATUS[turn.status] || STATUS.done));

const TOOL_GLYPH = { Read: '▤', Grep: '⌕', Glob: '⌕', Edit: '✎', Write: '✎', Bash: '>_', WebFetch: '↗', WebSearch: '⌕', Task: '⎇' };
const toolGlyph = (name) => TOOL_GLYPH[name] || '⚙';

const VARIANTS = [
  { key: 'A', name: '时间线', hint: '一条按时间排列的完整事件流' },
  { key: 'B', name: '结论优先', hint: '回答在前，工具/文件/用量分层审阅' },
  { key: 'C', name: '胶片', hint: '事件胶片 + 聚焦详情' },
];
const SCENARIOS = [
  { key: 'complete', label: '已完成' },
  { key: 'running', label: '运行中' },
  { key: 'approval', label: '等待审批' },
  { key: 'long', label: '长输出' },
  { key: 'error', label: '失败' },
  { key: 'locked', label: '锁定只读' },
];

/* ---------- state ---------- */
const params = new URLSearchParams(location.search);
const state = {
  variant: ['A', 'B', 'C'].includes(params.get('variant')) ? params.get('variant') : 'A',
  scenario: SCENARIOS.some((s) => s.key === params.get('state')) ? params.get('state') : 'complete',
  zoom: params.get('zoom') === 'map' ? 'map' : 'work',
  selected: params.get('node') || 's2-3',
  panelOpen: params.get('panel') !== '0',
  expandedThinking: new Set(),
  expandedTools: new Set(),
  expandedGroups: new Set(['Bash']),
  expandedCalls: new Set(),
  expandedFiles: new Set(),
  filmIndex: null,
  follow: true,
  toolFilter: 'all',
  jump: null,
  sessionView: params.get('session') || null,
};

function persist() {
  const p = new URLSearchParams();
  if (state.variant !== 'A') p.set('variant', state.variant);
  if (state.scenario !== 'complete') p.set('state', state.scenario);
  if (state.zoom === 'map') p.set('zoom', 'map');
  if (state.selected !== 's2-3') p.set('node', state.selected);
  if (!state.panelOpen) p.set('panel', '0');
  if (state.sessionView) p.set('session', state.sessionView);
  const qs = p.toString();
  history.replaceState(null, '', qs ? '?' + qs : location.pathname);
}

function resetTransient() {
  state.expandedThinking = new Set();
  state.expandedTools = new Set();
  state.expandedGroups = new Set(['Bash']);
  state.expandedCalls = new Set();
  state.expandedFiles = new Set();
  state.filmIndex = null;
  state.follow = true;
  state.toolFilter = 'all';
  state.expandedTools = new Set(state.scenario === 'long' ? ['t1'] : state.scenario === 'error' ? ['t2'] : state.scenario === 'running' ? ['t3'] : []);
  state.expandedCalls = new Set(state.scenario === 'long' ? ['t1'] : []);
}

resetTransient();

/* ---------- fixtures ---------- */
const usage = (input, output, cache, durationMs, cost) => ({ input, output, cache, durationMs, cost });

function tool(id, name, target, args, ms, output, extra = {}) {
  return {
    kind: 'tool', id, name, target, args, ms, output,
    status: 'ok', outKind: 'text', write: ['Edit', 'Write', 'Bash'].includes(name),
    ...extra,
  };
}

function makeTurn(cfg) {
  const events = [];
  if (cfg.thinking) {
    events.push({ kind: 'thinking', id: 'th', text: cfg.thinking, tokens: cfg.thinkingTokens || 960, ms: cfg.thinkingMs || 4200, partial: !!cfg.thinkingPartial });
  }
  (cfg.texts || []).forEach((t, i) => {
    events.push({ kind: 'text', id: 'tx' + (i + 1), text: t.text, streaming: !!t.streaming, stamp: t.stamp || '' });
  });
  (cfg.tools || []).forEach((t) => events.push(t));
  (cfg.approvals || []).forEach((a) => events.push(a));
  if (cfg.turnError) events.push({ kind: 'turnError', id: 'te', text: cfg.turnError });
  if (cfg.files && cfg.files.length) events.push({ kind: 'files', id: 'fl', files: cfg.files });
  return {
    id: cfg.id, index: cfg.index, title: cfg.title, q: cfg.q, a: cfg.a || '',
    status: cfg.status || 'done', locked: !!cfg.locked, plan: cfg.plan || null,
    startedAt: cfg.startedAt || '12:30:04', endedAt: cfg.endedAt || '',
    model: cfg.model || 'claude-sonnet-4-5', permissionMode: cfg.permissionMode || 'acceptEdits',
    usage: cfg.usage || usage(12400, 2100, 8900, 42000, 0.084),
    events, sessionId: cfg.sessionId || 's2', isPending: !!cfg.isPending,
    turnId: cfg.turnId || 't_' + cfg.id.replace('-', '_'),
  };
}

const PATCH_CSV = [
  { t: 'hunk', s: '@@ -14,9 +14,12 @@ export function toCsv(rows: Row[]): string {' },
  { t: 'meta', s: '   const headers = normalizeHeaders(rows)' },
  { t: 'del', s: '-  const text = format(rows)' },
  { t: 'del', s: '-  return text' },
  { t: 'add', s: '+  // normalize once, then format; format() no longer escapes headers' },
  { t: 'add', s: '+  const text = formatRows(rows, { headers })' },
  { t: 'add', s: '+  return text' },
  { t: 'meta', s: ' }' },
  { t: 'hunk', s: '@@ -28,6 +31,9 @@ function formatRows(rows, opts) {' },
  { t: 'meta', s: '   return rows.map((r) => r.map(escapeCell).join(","))' },
  { t: 'add', s: '+  // escapeCell is the only place that escapes; callers must not pre-escape' },
  { t: 'add', s: '+  // regression: test/export/csv.test.ts -> "escapes headers once"' },
];
const PATCH_TEST = [
  { t: 'hunk', s: '@@ -0,0 +1,24 @@' },
  { t: 'add', s: '+import { describe, expect, it } from "vitest"' },
  { t: 'add', s: '+import { toCsv } from "../../src/export/csv"' },
  { t: 'add', s: '+' },
  { t: 'add', s: '+describe("toCsv headers", () => {' },
  { t: 'add', s: '+  it("escapes headers once", () => {' },
  { t: 'add', s: '+    const out = toCsv([{ "a,b": "1" }])' },
  { t: 'add', s: '+    expect(out.split("\\n")[0]).toBe("\'a,b\'")' },
  { t: 'add', s: '+  })' },
  { t: 'add', s: '+})' },
];

const LONG_LINES = (() => {
  const lines = [
    '> vitest run test/export', '',
    ' RUN  v2.1.9 /home/xu/work/export-kit', '',
    ' ✓ test/export/json.test.ts (9 tests) 812ms',
    ' ❯ test/export/csv.test.ts (14 tests | 2 failed) 1904ms',
    '   ✓ escapes commas in cells',
    '   ✗ escapes headers once',
    '     AssertionError: expected \'"a,b"\' to be \'a,b\'',
    '   ✗ keeps column order',
    '     AssertionError: expected [b,a] to equal [a,b]',
  ];
  for (let i = 1; i <= 60; i++) {
    lines.push('   ' + (i % 7 === 0 ? '✗' : '✓') + ' export case ' + String(i).padStart(2, '0') + ' (' + ((i % 5) + 1) + 'ms)');
  }
  lines.push('', ' Test Files  1 failed | 1 passed (2)', '      Tests  2 failed | 21 passed (23)', '   Duration  9.20s');
  return lines.join('\n');
})();

const SHELL_PARTIAL = [
  '> vitest run test/export', '',
  ' RUN  v2.1.9 /home/xu/work/export-kit', '',
  ' ✓ test/export/json.test.ts (9 tests) 801ms',
  ' ❯ test/export/csv.test.ts (14 tests | 2 failed) 1204ms',
  '   ✗ escapes headers once',
  '     AssertionError: expected \'"a,b"\' to be \'a,b\'',
  '   ...running',
].join('\n');

function primaryTurn(scenario) {
  const base = {
    id: 's2-3', index: 3, q: '修复导出 CSV 时表头被重复转义的问题，并补一个回归测试。',
    startedAt: '12:30:04', sessionId: 's2', permissionMode: 'acceptEdits',
  };

  if (scenario === 'running') {
    return makeTurn({
      ...base, title: '正在定位 CSV 表头问题', status: 'running', endedAt: '',
      a: '正在运行 test/export，确认影响面…',
      thinking: '先确认失败用例与入口，再只跑 export 测试定位；如果只是重复转义，改动应限于 CSV 分支。',
      thinkingTokens: 640, thinkingMs: 3200, thinkingPartial: true,
      texts: [
        { text: '先确认失败用例，再运行一次 export 测试。', stamp: '12:30:09' },
        { text: '看起来是 CSV 分支的表头被转义了两次，我先跑完测试确认影响面，再决定改哪里。', streaming: true },
      ],
      tools: [
        tool('t1', 'Read', 'test/export/csv.test.ts', 'test/export/csv.test.ts', 210,
          'describe("toCsv headers", () => {\n  it("escapes headers once", () => {\n    const out = toCsv([{ "a,b": "1" }])\n    expect(out.split("\\n")[0]).toBe(\'a,b\')\n  })\n})\n'),
        tool('t2', 'Grep', '"header" · test/export', 'pattern: "header" · path: test/export', 120,
          'test/export/csv.test.ts:12:  it("escapes headers once", () => {\ntest/export/csv.test.ts:19:  it("keeps column order", () => {\ntest/export/json.test.ts:8:  it("keeps header order", () => {\n'),
        tool('t3', 'Bash', 'npm test -- export', 'npm test -- export', 18000, SHELL_PARTIAL,
          { status: 'running', dark: true, expanded: true, live: true }),
      ],
      usage: usage(8200, 640, 4200, 18000, 0.031),
    });
  }

  if (scenario === 'approval') {
    return makeTurn({
      ...base, title: '等待写入确认', status: 'waiting', endedAt: '',
      a: '需要修改 CSV 导出实现；写文件前请求一次确认。',
      thinking: '根因已确认：CSV 分支把已经转义过的表头又转义了一次。改动只涉及一个文件，写之前请求一次确认。',
      thinkingTokens: 720, thinkingMs: 3600,
      texts: [{ text: '需要修改 CSV 导出实现；写文件前我会请求确认。', stamp: '12:30:18' }],
      tools: [
        tool('t1', 'Read', 'src/export/csv.ts', 'src/export/csv.ts', 260,
          'export function toCsv(rows: Row[]): string {\n  const headers = normalizeHeaders(rows)\n  const text = format(rows)\n  return text\n}\n'),
        tool('t2', 'Grep', '"format(" · src', 'pattern: "format\\\\(" · path: src', 90,
          'src/export/index.ts:42:  return format(rows)\nsrc/export/csv.ts:17:  const text = format(rows)\nsrc/export/json.ts:11:  const text = format(rows)\n'),
      ],
      approvals: [{
        kind: 'approval', id: 'ap1', tool: 'Write', target: 'src/export/csv.ts',
        reason: '需要写入 src/export/csv.ts（+31 −9）',
        args: 'path: src/export/csv.ts\nmode: overwrite\ndiff: +31 −9\n\n计划：归一化表头后再格式化，去掉重复转义。',
        status: 'pending', outcome: null, decidedAt: '',
      }],
      plan: [
        { text: '读取导出入口与 CSV 分支', state: 'done' },
        { text: '归一化表头，去掉重复转义', state: 'doing' },
        { text: '补回归测试并运行 test/export', state: 'todo' },
      ],
      usage: usage(6800, 380, 3100, 12000, 0.024),
    });
  }

  if (scenario === 'long') {
    return makeTurn({
      ...base, title: '运行 test/export 的长输出', status: 'done', endedAt: '12:31:20',
      a: '长输出里只有两条失败，都落在 CSV 表头断言；其余 21 条通过。',
      thinking: '先跑全量 export 测试拿到失败清单；输出可能很长，只把失败段落带进结论。',
      thinkingTokens: 880, thinkingMs: 3900,
      texts: [
        { text: '先跑全量 export 测试，确认失败范围。', stamp: '12:30:10' },
        { text: '长输出里只有两条失败，都落在 CSV 表头断言上；其余 21 条通过。改动点与前一轮一致。', stamp: '12:31:16' },
      ],
      tools: [
        tool('t1', 'Bash', 'npm test -- export', 'npm test -- export', 9200, LONG_LINES,
          { dark: true, expanded: true }),
      ],
      files: [
        { path: 'src/export/csv.ts', add: 31, del: 9, stat: 'modified', patch: PATCH_CSV },
        { path: 'test/export/csv.test.ts', add: 24, del: 0, stat: 'added', patch: PATCH_TEST },
      ],
      usage: usage(10400, 1500, 7100, 9200, 0.062),
    });
  }

  if (scenario === 'error') {
    return makeTurn({
      ...base, title: '编辑失败，本轮已停止', status: 'error', endedAt: '12:30:31',
      a: '编辑未应用：文件在读取后被外部修改；本轮已停止，未产生文件变更。',
      thinking: '先读文件再改；如果编辑锚点失效，不要继续猜，停止并报告。',
      thinkingTokens: 540, thinkingMs: 2300,
      texts: [
        { text: '先读文件再改。', stamp: '12:30:08' },
        { text: '编辑没有应用成功：文件在读取后被外部修改。我停止了本轮，没有产生文件变更。', stamp: '12:30:31' },
      ],
      tools: [
        tool('t1', 'Read', 'src/export/csv.ts', 'src/export/csv.ts', 220,
          'export function toCsv(rows: Row[]): string {\n  const headers = normalizeHeaders(rows)\n  const text = format(rows)\n  return text\n}\n'),
        tool('t2', 'Edit', 'src/export/csv.ts', 'old_string: "const text = format(rows)"\nnew_string: "const text = formatRows(rows)"', 210,
          'Error: old_string not found in src/export/csv.ts\nThe file changed since it was read. Re-read the file and retry.', { status: 'error', outKind: 'error' }),
      ],
      turnError: '本轮失败 · 工具 Edit 返回错误；未写入任何文件。',
      usage: usage(7200, 900, 4800, 14300, 0.038),
    });
  }

  if (scenario === 'locked') {
    return makeTurn({
      ...base, title: '修复 CSV 表头重复转义（只读快照）', locked: true, status: 'done', endedAt: '12:31:18',
      a: '修好了：CSV 导出先归一化表头再统一格式化，避免双重转义；已补回归用例。',
      thinking: '先读入口与失败用例，确认表头在哪里被处理；只改 CSV 分支。',
      thinkingTokens: 1284, thinkingMs: 5400,
      texts: [
        { text: '先看导出入口与测试，再决定改动点。', stamp: '12:30:12' },
        { text: '问题在 CSV 分支：`format(rows)` 已经把表头转义了一次，外层又转义一次。JSON 分支不受影响。', stamp: '12:30:34' },
        { text: '修好了：CSV 导出改为先归一化表头、再统一格式化，避免双重转义；同时补了一个覆盖重复表头的回归用例。', stamp: '12:31:12' },
      ],
      tools: [
        tool('t1', 'Read', 'src/export/index.ts', 'src/export/index.ts', 420,
          'export { formatRows } from "./rows"\nexport { toCsv } from "./csv"\nexport { toJson } from "./json"\n'),
        tool('t2', 'Grep', '"format(" · src', 'pattern: "format\\\\(" · path: src', 180,
          'src/export/index.ts:42:  return format(rows)\nsrc/export/csv.ts:17:  const text = format(rows)\nsrc/export/json.ts:11:  const text = format(rows)\n'),
        tool('t3', 'Edit', 'src/export/csv.ts', 'old_string: "const text = format(rows)"\nnew_string: "const text = formatRows(rows)"', 260,
          'Applied 1 edit to src/export/csv.ts', { outKind: 'diff', patch: PATCH_CSV }),
        tool('t4', 'Bash', 'npm test -- export', 'npm test -- export', 8200,
          '> vitest run test/export\n\n RUN  v2.1.9 /home/xu/work/export-kit\n\n ✓ test/export/csv.test.ts (14 tests) 1.9s\n ✓ test/export/json.test.ts (9 tests) 0.8s\n\n Test Files  2 passed (2)\n      Tests  23 passed (23)\n   Duration  8.20s\n', { dark: true }),
      ],
      usage: usage(12400, 2100, 8900, 74000, 0.084),
    });
  }

  return makeTurn({
    ...base, title: '修复 CSV 表头重复转义', status: 'done', endedAt: '12:31:18',
    a: '修好了：CSV 导出先归一化表头再统一格式化，避免双重转义；已补回归用例。',
    thinking: '先读入口与失败用例，确认表头在哪里被处理；只改 CSV 分支，避免影响 JSON。',
    thinkingTokens: 1284, thinkingMs: 5400,
    texts: [
      { text: '先看导出入口与测试，再决定改动点。', stamp: '12:30:12' },
      { text: '问题在 CSV 分支：`format(rows)` 已经把表头转义了一次，外层又转义一次。JSON 分支不受影响。', stamp: '12:30:34' },
      { text: '修好了：CSV 导出改为先归一化表头、再统一格式化，避免双重转义；同时补了一个覆盖重复表头的回归用例。', stamp: '12:31:12' },
    ],
    tools: [
      tool('t1', 'Read', 'src/export/index.ts', 'src/export/index.ts', 420,
        'export { formatRows } from "./rows"\nexport { toCsv } from "./csv"\nexport { toJson } from "./json"\n'),
      tool('t2', 'Grep', '"format(" · src', 'pattern: "format\\\\(" · path: src', 180,
        'src/export/index.ts:42:  return format(rows)\nsrc/export/csv.ts:17:  const text = format(rows)\nsrc/export/json.ts:11:  const text = format(rows)\n'),
      tool('t3', 'Edit', 'src/export/csv.ts', 'old_string: "const text = format(rows)"\nnew_string: "const text = formatRows(rows)"', 260,
        'Applied 1 edit to src/export/csv.ts', { outKind: 'diff', patch: PATCH_CSV }),
      tool('t4', 'Bash', 'npm test -- export', 'npm test -- export', 8200,
        '> vitest run test/export\n\n RUN  v2.1.9 /home/xu/work/export-kit\n\n ✓ test/export/csv.test.ts (14 tests) 1.9s\n ✓ test/export/json.test.ts (9 tests) 0.8s\n\n Test Files  2 passed (2)\n      Tests  23 passed (23)\n   Start at  12:31:14\n   Duration  8.20s\n', { dark: true }),
      tool('t5', 'Write', 'test/export/csv.test.ts', 'append regression test ×1', 90,
        'Wrote 24 lines to test/export/csv.test.ts'),
    ],
    approvals: [{
      kind: 'approval', id: 'ap1', tool: 'Write', target: 'src/export/csv.ts',
      reason: '需要写入 1 个文件（+31 −9）', args: 'path: src/export/csv.ts\nmode: overwrite\ndiff: +31 −9',
      status: 'resolved', outcome: 'allowed-once', decidedAt: '12:31:08',
    }],
    files: [
      { path: 'src/export/csv.ts', add: 31, del: 9, stat: 'modified', patch: PATCH_CSV },
      { path: 'test/export/csv.test.ts', add: 24, del: 0, stat: 'added', patch: PATCH_TEST },
    ],
    usage: usage(12400, 2100, 8900, 74000, 0.084),
  });
}
