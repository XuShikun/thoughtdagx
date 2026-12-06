/* PROTOTYPE, throwaway. Ticket #19 — menu-only canvas locate.
   Fixed sample data only. Nothing here is an API proposal; field names are
   local to the prototype. Refresh resets everything. */

const CURRENT_CANVAS = { id: 'c-now', name: '检索实验画布' };
const OTHER_CANVAS = { id: 'c-lit', name: '文献综述' };

const WORKSPACES = [
  { id: 'ws-td', name: 'thoughtdag', path: '~/code/thoughtdag' },
  { id: 'ws-lit', name: '文献综述', path: '~/docs/lit-review' },
];

/* home = 会话投影所在的画布 id；archived / blank 决定行的可用性。 */
const SESSIONS = {
  s1: {
    id: 's1', ws: 'ws-td', title: '检索策略·消融实验', updated: '今天',
    turns: 6, home: CURRENT_CANVAS.id, generation: 1, running: true,
  },
  s2: {
    id: 's2', ws: 'ws-lit', title: '文献综述·初稿', updated: '昨天',
    turns: 12, home: OTHER_CANVAS.id, generation: 2,
  },
  s3: {
    id: 's3', ws: 'ws-td', title: '指标复核', updated: '2 天前',
    turns: 4, home: null,
  },
  s4: {
    id: 's4', ws: 'ws-td', title: '旧版清洗脚本', updated: '3 天前',
    turns: 9, home: CURRENT_CANVAS.id, generation: 1, locked: true,
  },
  s5: {
    id: 's5', ws: 'ws-td', title: '审计脚本草稿', updated: '上周',
    turns: 3, home: null, archived: true,
  },
  s6: {
    id: 's6', ws: 'ws-td', title: '新的会话', updated: '刚刚',
    turns: 0, home: null, blank: true,
  },
};

const WS_SESSIONS = {
  'ws-td': ['s1', 's3', 's4', 's5', 's6'],
  'ws-lit': ['s2'],
};

const FRAMES = {
  [CURRENT_CANVAS.id]: [
    {
      sessionId: 's1', x: 64, y: 52, kind: 'writable',
      turns: [
        ['检索策略里消融实验的分组怎么定？', '按退火温度分三组，每组固定随机种子……'],
        ['补一组不加温度的对照', '已加入 t=0 对照，结果见下表……'],
      ],
    },
    {
      sessionId: 's4', x: 430, y: 52, kind: 'locked',
      turns: [
        ['把旧清洗脚本的过滤步骤列出来', '步骤 1–7，其中第 4 步依赖外部词典……'],
      ],
    },
  ],
  [OTHER_CANVAS.id]: [
    {
      sessionId: 's2', x: 64, y: 52, kind: 'writable',
      turns: [
        ['初稿的章节顺序先按哪版？', '先从问题背景切入，再讲检索方法……'],
      ],
    },
  ],
};

/* 状态矩阵：行状态 × 入口。菜单是唯一的定位入口。 */
const MATRIX = [
  ['已导入 · 当前画布', '可拖', '在画布中定位', '定位到本画布并高亮分区'],
  ['已导入 · 其他画布', '可拖', '打开归属画布「文献综述」', '切换到归属画布并高亮分区'],
  ['未导入', '可拖', '导入会话…', '打开导入流程'],
  ['已归档 · 未导入', '不可拖', '导入会话… / 取消归档', '行仍可通过菜单操作'],
  ['已归档 · 已导入', '不可拖', '在画布中定位 / 取消归档', '定位入口不因归档消失'],
  ['空白会话（无轮次）', '不可拖', '无菜单、无入口', '没有可导入的轮次，也没有「更多」'],
  ['搜索结果行', '不可拖', '无菜单、无入口', '入口只在工作区树的行上'],
  ['触屏', '不可用', '与桌面相同', '菜单触发常驻，菜单是唯一点击入口'],
];
