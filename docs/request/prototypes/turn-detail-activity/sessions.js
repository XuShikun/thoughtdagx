/* PROTOTYPE, throwaway. Ticket #11 — session frames and secondary turns. */

function buildData(scenario) {
  const primary = primaryTurn(scenario);

  const s1 = {
    id: 's1', title: '重构导出管线', cwd: '~/work/export-kit', origin: 'created',
    status: 'done', cost: '$0.21', left: 16, top: 16, width: 326,
    turns: [
      makeTurn({
        id: 's1-1', index: 1, sessionId: 's1', title: '梳理导出调用链',
        q: '梳理导出模块的调用链，标出两条分支共用与分叉的地方。',
        a: '入口 → formatRows → csv/json；两条分支共用表头归一化，CSV 额外做一次单元格转义，JSON 直接序列化。',
        texts: [{ text: '入口 → `formatRows` → csv/json。共用表头归一化；CSV 额外做单元格转义，JSON 直接序列化。' }],
        thinking: '先读 index.ts，再看 csv.ts 和 json.ts 的调用差异。', thinkingTokens: 720,
        tools: [
          tool('s1a', 'Read', 'src/export/index.ts', 'src/export/index.ts', 300, 'export { formatRows } from "./rows"\nexport { toCsv } from "./csv"\nexport { toJson } from "./json"\n'),
          tool('s1b', 'Grep', 'formatRows · src/export', 'pattern: "formatRows" · path: src/export', 140, 'src/export/index.ts:1: export { formatRows } from "./rows"\nsrc/export/csv.ts:16:  const rows = formatRows(input)\nsrc/export/json.ts:10:  const rows = formatRows(input)\n'),
        ],
        usage: usage(12400, 900, 10200, 12800, 0.041),
      }),
      makeTurn({
        id: 's1-2', index: 2, sessionId: 's1', title: 'JSON 字段顺序不稳定',
        q: '为什么 JSON 导出的字段顺序不稳定？',
        a: '对象键顺序取决于插入顺序。改为按 schema 的字段顺序排序后再序列化。',
        texts: [{ text: '对象键顺序取决于插入顺序；改为按 schema 的字段顺序排序后再 `JSON.stringify`。' }],
        thinking: '对比同一份数据两次导出的键顺序，确认是插入顺序问题。', thinkingTokens: 610,
        tools: [
          tool('s1c', 'Read', 'src/export/json.ts', 'src/export/json.ts', 180, 'export function toJson(rows) {\n  return JSON.stringify(rows.map(toPlain))\n}\n'),
          tool('s1d', 'Grep', 'schemaOrder · src', 'pattern: "schemaOrder" · path: src', 90, 'src/schema.ts:22: export function schemaOrder(schema) {\n'),
        ],
        usage: usage(9800, 760, 8100, 9600, 0.033),
      }),
      makeTurn({
        id: 's1-3', index: 3, sessionId: 's1', title: '补导出契约测试',
        q: '给导出加一个契约测试，覆盖空表、缺列和转义。',
        a: '已加 6 个契约用例，覆盖空表、缺列、逗号/引号转义与表头顺序；全部通过。',
        texts: [{ text: '已加 6 个契约用例，覆盖空表、缺列、逗号/引号转义与表头顺序；全部通过。' }],
        thinking: '契约测试只断言输出形状，不锁实现细节。', thinkingTokens: 480,
        tools: [
          tool('s1e', 'Read', 'test/export/contract.test.ts', 'test/export/contract.test.ts', 120, '// no contract tests yet\n'),
          tool('s1f', 'Write', 'test/export/contract.test.ts', 'create contract suite', 80, 'Wrote 48 lines to test/export/contract.test.ts'),
          tool('s1g', 'Bash', 'npm test -- contract', 'npm test -- contract', 4100, '> vitest run test/export/contract\n\n ✓ test/export/contract.test.ts (6 tests) 1.2s\n\n Tests  6 passed (6)\n', { dark: true }),
        ],
        files: [{ path: 'test/export/contract.test.ts', add: 48, del: 0, stat: 'added', patch: PATCH_TEST }],
        usage: usage(7600, 640, 6200, 8200, 0.029),
      }),
    ],
  };

  const s2 = {
    id: 's2', title: '排查 test/export 失败', cwd: '~/work/export-kit', origin: 'imported',
    status: primary.locked ? 'locked' : (primary.status === 'waiting' ? 'waiting' : (primary.status === 'running' ? 'running' : (primary.status === 'error' ? 'error' : 'done'))),
    cost: '$0.14', left: 362, top: 16, width: 348,
    turns: [
      makeTurn({
        id: 's2-1', index: 1, sessionId: 's2', title: '定位失败用例',
        q: '定位 test/export 的失败用例。',
        a: '失败集中在 CSV 表头断言：2 条用例期望表头只转义一次。',
        texts: [{ text: '失败集中在 CSV 表头断言：2 条用例期望表头只转义一次。' }],
        thinking: '先跑一次 export 测试，拿到失败用例名。', thinkingTokens: 500,
        tools: [
          tool('s2a', 'Bash', 'npm test -- export', 'npm test -- export', 7400, '> vitest run test/export\n\n ❯ test/export/csv.test.ts (14 tests | 2 failed)\n   ✗ escapes headers once\n   ✗ keeps column order\n\n Tests  2 failed | 21 passed (23)\n', { dark: true }),
          tool('s2b', 'Read', 'test/export/csv.test.ts', 'test/export/csv.test.ts', 160, 'describe("toCsv headers", () => {\n  it("escapes headers once", () => { ... })\n})\n'),
        ],
        usage: usage(8400, 700, 6000, 7800, 0.036),
      }),
      makeTurn({
        id: 's2-2', index: 2, sessionId: 's2', title: '确认引入版本',
        q: '确认是哪一次改动引入了失败。',
        a: '由 1.4.2 的表头归一化改动引入：CSV 分支开始重复转义表头。',
        texts: [{ text: '由 1.4.2 的表头归一化改动引入：CSV 分支开始重复转义表头。' }],
        thinking: '对比 1.4.1 与 1.4.2 的 csv.ts 差异。', thinkingTokens: 680,
        tools: [
          tool('s2c', 'Bash', 'git diff v1.4.1..v1.4.2 -- csv.ts', 'git diff v1.4.1..v1.4.2 -- src/export/csv.ts', 1300, 'diff csv.ts', {
            outKind: 'diff',
            patch: [
              { t: 'meta', s: 'diff --git a/src/export/csv.ts b/src/export/csv.ts' },
              { t: 'hunk', s: '@@ -14,6 +14,8 @@ export function toCsv(rows) {' },
              { t: 'del', s: '-  const text = format(rows)' },
              { t: 'add', s: '+  const headers = normalizeHeaders(rows)' },
              { t: 'add', s: '+  const text = format(rows)' },
            ],
          }),
          tool('s2d', 'Grep', 'normalizeHeaders · src/export', 'pattern: "normalizeHeaders" · path: src/export', 100, 'src/export/csv.ts:15:  const headers = normalizeHeaders(rows)\nsrc/export/rows.ts:8: export function normalizeHeaders(rows) {\n'),
        ],
        usage: usage(9200, 610, 7000, 6400, 0.034),
      }),
      primary,
      makeTurn({
        id: 's2-4', index: 4, sessionId: 's2', title: '下一步输入', q: '', a: '',
        status: 'pending', isPending: true, usage: usage(0, 0, 0, 0, 0),
      }),
    ],
  };

  return { sessions: [s1, s2], primary };
}

let data = buildData(state.scenario);

function findTurn(id) {
  for (const s of data.sessions) {
    const t = s.turns.find((x) => x.id === id);
    if (t) return { turn: t, session: s };
  }
  return null;
}
const current = () => findTurn(state.selected);
const currentTurn = () => (current() ? current().turn : null);
const pendingApproval = (turn) => (turn ? turn.events.find((e) => e.kind === 'approval' && e.status === 'pending') : null);
const toolsOf = (turn) => turn.events.filter((e) => e.kind === 'tool');
const approvalsOf = (turn) => turn.events.filter((e) => e.kind === 'approval');
const filesOf = (turn) => {
  const ev = turn.events.find((e) => e.kind === 'files');
  return ev ? ev.files : [];
};
const answerAll = (turn) => turn.events.filter((e) => e.kind === 'text').map((e) => e.text).join('\n\n');
const lastText = (turn) => {
  const texts = turn.events.filter((e) => e.kind === 'text');
  return texts.length ? texts[texts.length - 1] : null;
};
const allPending = () => {
  const out = [];
  data.sessions.forEach((s) => s.turns.forEach((t) => {
    const a = pendingApproval(t);
    if (a) out.push({ session: s, turn: t, approval: a });
  }));
  return out;
};
