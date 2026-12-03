/* PROTOTYPE, throwaway. v3.
   The review selected Frame as the session grouping model:
   - one session = one frame, and the frame holds that session's native Q&A chain;
   - a fork always creates a NEW session, connected by a solid structural edge;
   - no inherited-prefix strip: the canvas already shows the shared upstream chain;
   - converting to compiled context is session-level and happens in place: the frame
     stays, its style changes, and the turn nodes become ordinary native nodes;
   - agent turns are distinguished by a node-style variant, never by a text eyebrow.

   B (spine) and C (ribbon) remain only as rejected structural comparisons from v2.
   They are reachable with ?variant=B|C and are labelled as superseded. */

const VARIANTS = [
  { key: 'A', name: 'Frame 分区（选定）', note: '一个 session 一个分区，分区内是原生轮次链' },
  { key: 'B', name: 'Spine 脊线（已否决）', note: 'v2 对照：会话内无分叉后，脊线冗余' },
  { key: 'C', name: 'Ribbon 泳道（已否决）', note: 'v2 对照：横向密度视图，实施成本高' },
];

const SIDE_SESSIONS = [
  { id: 'x1', title: '记忆系统调研', meta: 'Claude Code · 32 轮 · 2 小时前', imported: true },
  { id: 'x2', title: '审计数据清洗', meta: 'Claude Code · 14 轮 · 昨天', imported: true },
  { id: 'x3', title: '检索策略 v2', meta: 'Claude Code · 8 轮 · 3 天前', imported: false },
  { id: 'x4', title: '旧版检索笔记', meta: 'Claude Code · 6 轮 · 上周', imported: false },
];

/* Solid = structural: continuation and branch. Dashed = reference. Injection is
   deliberately not drawn here; its stroke belongs to #4 (and its payload to #14). */
const EDGE = {
  cont: { color: '#6B5CE7', dash: '', marker: 'arrow-cont', width: 2 },
  fork: { color: '#6B5CE7', dash: '', marker: 'arrow-cont', width: 2 },
  ref: { color: '#968C77', dash: '5 4', marker: 'arrow-cross', width: 1.6 },
  inject: { color: '#968C77', dash: '5 4', marker: 'arrow-cross', width: 1.6 },
};

/* ---------- small builders ---------- */

function chips(items) {
  return `<div class="chips">${items.map((c) => `<span class="chip ${c.kind || ''}">${c.text}</span>`).join('')}</div>`;
}

function dot(status) {
  return `<span class="status-dot dot-${status}"></span>`;
}

function card(kind, x, y, w, h, inner, extra = '') {
  return `<div class="node ${kind}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px" ${extra}>${inner}</div>`;
}

/* Agent turns and ordinary conversation nodes share one structure. The only
   difference is the rail signature: agent turns get a second, thin inner rail.
   No "agent turn" text anywhere. */
function turnCard(t, x, y, w = 228, h = 104, opts = {}) {
  const classes = ['node', 'turn'];
  if (!opts.converted) classes.push('agent');
  if (opts.converted) classes.push('converted');
  if (t.pending) classes.push('is-pending');
  if (opts.root) classes.push('is-root');
  if (opts.fork) classes.push('is-fork');
  const status = opts.converted ? '' : t.pending ? dot('waiting') : t.running ? dot('running') : '';
  const edit = opts.converted ? '<button class="mini-btn" data-noop title="编辑这个画布节点">编辑</button>' : '';
  return card(
    classes.join(' '), x, y, w, h,
    `<div class="node-head">
       ${t.no ? `<span class="turn-no">#${t.no}</span>` : ''}
       <span class="spacer"></span>${status}${edit}
     </div>
     <div class="node-body">
       <div class="headline">${t.title}</div>
       <div class="detail">${t.detail || ''}</div>
       ${t.chips ? chips(t.chips) : ''}
     </div>`,
    opts.extra || '',
  );
}

function convCard(x, y, w, h) {
  return card(
    'conv', x, y, w, h,
    `<div class="node-head"><span class="spacer"></span><span class="chip accent">compiled context</span></div>
     <div class="node-body">
       <div class="headline">两路口径各自适合什么决策？</div>
       <div class="detail">口径 A 用来调检索器；口径 B 用来验收产品。别用 A 证明用户价值。</div>
       ${chips([{ text: '2.1k tok' }, { text: '可被引用', kind: 'accent' }])}
     </div>`,
  );
}

function noteCard(x, y, w, h) {
  return card(
    'note', x, y, w, h,
    `<div class="node-head"><span class="eyebrow warm">材料节点</span><span class="spacer"></span><button class="mini-btn" data-noop title="注入到待输入轮次">注入</button></div>
     <div class="node-body">
       <div class="headline">审计口径：金额按分计</div>
       <div class="detail">汇率取交易日中间价；原始值与换算依据都要留痕。</div>
     </div>`,
  );
}

/* v2 comparison only: a single converted card. Kept for B/C. */
function convertedCard(x, y, w, h, compact = false) {
  return card(
    'converted', x, y, w, h,
    `<div class="node-head">
       <span class="chip accent">compiled context</span>
       <span class="spacer"></span>
       <button class="mini-btn" data-noop title="编辑这个上下文">编辑</button>
     </div>
     <div class="node-body">
       <div class="headline">检索笔记 · 评估口径与评估集</div>
       ${compact ? '' : '<div class="detail">2 个节点 · 12.4k tok · 由会话显式转换，之后由画布管理。</div>'}
       <div class="converted-actions">
         <button class="mini-btn" data-noop title="重建上下文">重建</button>
         <span class="chip">可被对话节点引用</span>
       </div>
     </div>`,
  );
}

function inheritStrip(x, y, w) {
  return `<div class="inherit-strip" style="left:${x}px;top:${y}px;width:${w}px">
    <span class="inherit-mark">↳</span>
    <span>继承前缀 · 2 轮（源 #1–#2）· 只作上下文</span>
  </div>`;
}

let LABELS = [];

function path(d, kind, sess = '', label = null) {
  const e = EDGE[kind];
  if (label) {
    LABELS.push(`<div class="edge-label ${label.cls || ''}" style="left:${label.x}px;top:${label.y}px" data-sess="${sess}">${label.text}</div>`);
  }
  return `<path d="${d}" fill="none" stroke="${e.color}" stroke-width="${e.width}"
    ${e.dash ? `stroke-dasharray="${e.dash}"` : ''} marker-end="url(#${e.marker})" data-sess="${sess}" />`;
}

function svg(paths) {
  // Labels are HTML siblings, never children of <svg>.
  const labels = LABELS.join('');
  LABELS = [];
  return `<svg class="edges" viewBox="0 0 1280 900" aria-hidden="true">${paths.join('')}</svg>${labels}`;
}

/* ---------- session data ---------- */

const S1 = {
  key: 's1', title: '文献综述 · 检索策略', provider: 'Claude Agent SDK', cwd: '~/research/agent-memory',
  status: 'running', statusLabel: '运行中', cost: '$0.42', ctx: '上下文 38%', source: '侧边栏导入',
};
const S2 = {
  key: 's2', title: '审计数据清洗', provider: 'Claude Agent SDK', cwd: '~/work/audit-2026',
  status: 'idle', statusLabel: '空闲', cost: '$0.18', ctx: '上下文 12%', source: '新建会话',
};
const S3 = {
  key: 's3', title: '分支：替代检索策略', provider: 'Claude Agent SDK', cwd: '~/research/agent-memory',
  status: 'waiting', statusLabel: '等待审批', cost: '$0.07', ctx: '本会话 2 轮', source: '从 #2 分支',
};
const S4 = {
  key: 's4', title: '检索笔记（已转换）', provider: '画布上下文', cwd: '',
  status: 'idle', statusLabel: '可编辑', cost: '12.4k tok', ctx: '2 个节点', source: '由「检索笔记 v1」原地转换',
};

const T = {
  t1: { no: 1, title: '比较向量检索与混合检索在长文档问答中的表现', detail: '先确定评估口径：段落级召回，还是答案级正确性？', chips: [{ text: '1.2k tok' }] },
  t2: { no: 2, title: '混合检索在段落召回上更稳', detail: 'BM25 补足专名与数字，向量负责语义漂移。建议做一次消融。', chips: [{ text: '3 次工具调用' }, { text: '8.4k tok' }] },
  t3: { no: 3, title: '消融设计：改写查询 + 两路召回', detail: '120 个问题 × 四组配置，记录召回、延迟与成本。', chips: [{ text: '5 次工具调用' }, { text: '12.1k tok' }] },
  t4: { no: 4, title: '整理成综述提纲', detail: '按已确认的口径列出证据、缺口与下一步实验。', chips: [{ text: '4.2k tok' }] },
  u1: { no: 1, title: '清洗 2026 Q1 审计流水', detail: '金额统一到分，保留原始值与换算依据。', chips: [{ text: '2.0k tok' }] },
  a2: { no: 2, title: '发现 1,284 条金额精度异常', detail: '已按交易日汇率回算；异常集中在跨境报销。', chips: [{ text: '4 次工具调用' }, { text: '6.7k tok' }] },
  pending: { pending: true, title: '等待输入', detail: '目标轮次尚未产生回答；可注入画布材料，发送前仍能补自己的说明。' },
  f1: { no: 1, title: '改用稀疏检索为主的理由', detail: '稀疏检索更省 token，但专名召回需要 BM25 兜底。', chips: [{ text: '1.4k tok' }] },
  f2: { no: 2, title: '稀疏检索在专名密集语料上更优', detail: '等待批准：是否下载完整评测集。', chips: [{ text: '等待审批', kind: 'warm' }] },
  r1: { no: 1, title: '两路口径各自适合什么决策？', detail: '口径 A 用来调检索器；口径 B 用来验收产品。', chips: [{ text: '2.1k tok' }] },
  r2: { no: 2, title: '把口径写进评估集', detail: '每个问题标注适用口径，避免用 A 证明用户价值。', chips: [{ text: '3.8k tok' }] },
};

/* ---------- A. FRAME (selected) ---------- */

function frameHeadV3(s, sid, converted, turnsCount) {
  const meta = [s.provider, s.cwd, s.source].filter(Boolean).join(' · ');
  return `<div class="frame-head" data-collapse="${sid}">
      <span class="frame-title">${s.title}</span>
      ${converted
        ? '<span class="chip accent">compiled context</span>'
        : `<span class="status-dot dot-${s.status}"></span><span class="frame-meta">${s.statusLabel}</span>`}
      <span class="spacer"></span>
      <span class="frame-meta">${converted ? '画布管理 · 可编辑' : `${s.cost} · ${s.ctx}`}</span>
      <button class="frame-collapse" aria-label="折叠会话">▾</button>
    </div>
    <div class="frame-sub">
      <span class="frame-meta">${converted ? `${s.source} · ${turnsCount} 个节点` : meta}</span>
      <span class="spacer"></span>
      ${converted
        ? '<button class="mini-btn" data-noop title="编辑这个画布上下文">编辑</button><button class="mini-btn" data-noop title="重建上下文">重建</button>'
        : `<button class="freeze-link" data-convert="${sid}" title="把整个 session 原地转为 compiled context，之后由画布管理">▣ 转为上下文</button>`}
    </div>`;
}

function frameSummary(s, turnsCount, converted) {
  return converted
    ? `${turnsCount} 轮 · 已转为画布上下文 · 可编辑`
    : `${turnsCount} 轮 · ${s.cost} · ${s.statusLabel}`;
}

function renderA() {
  const s1Converted = converted.has('s1');
  const s2Converted = converted.has('s2');
  const s3Converted = converted.has('s3');
  const s1 = s1Converted ? { ...S1, source: '由「文献综述 · 检索策略」原地转换' } : S1;
  const s2 = s2Converted ? { ...S2, source: '由「审计数据清洗」原地转换' } : S2;
  const s3 = s3Converted ? { ...S3, source: '由「分支：替代检索策略」原地转换' } : S3;
  const s1Collapsed = collapsed.has('s1');
  const s2Collapsed = collapsed.has('s2');
  const s3Collapsed = collapsed.has('s3');
  const s4Collapsed = collapsed.has('s4');

  const paths = [];
  if (!s1Collapsed) {
    paths.push(
      path('M259,236 L259,246', 'cont', 's1'),
      path('M259,356 L259,366', 'cont', 's1'),
      path('M259,476 L259,486', 'cont', 's1'),
    );
  }
  if (!s2Collapsed) {
    paths.push(
      path('M1110,236 L1110,246', 'cont', 's2'),
      path('M1110,356 L1110,366', 'cont', 's2'),
    );
  }
  if (!s3Collapsed) paths.push(path('M730,236 L730,246', 'cont', 's3'));
  if (!s4Collapsed) paths.push(path('M730,570 L730,580', 'cont', 's4'));

  // A fork is a new session, but it shares upstream nodes: solid structural edge.
  if (!s1Collapsed && !s3Collapsed) {
    paths.push(path('M470,301 C505,301 525,181 564,181', 'fork', 's1 s3', {
      x: 517, y: 238, text: '分支',
    }));
  }

  // Reference is the only dashed relation shown here; its final stroke is #4.
  if (!s1Collapsed) {
    paths.push(path('M174,640 C174,620 259,616 259,596', 'ref', 's1', {
      x: 208, y: 622, text: '引用 · 只读摘要',
    }));
  }

  return svg(paths) + `
  <div class="frame ${s1Converted ? 'converted-frame' : 's1'} ${s1Collapsed ? 'collapsed' : ''}"
       style="left:24px;top:56px;width:470px;height:${s1Collapsed ? 86 : 560}px" data-session-group="s1">
    ${frameHeadV3(s1, 's1', s1Converted, 4)}
    <div class="frame-body">
      ${turnCard(T.t1, 24, 70, 422, 110, { root: true, converted: s1Converted })}
      ${turnCard(T.t2, 24, 190, 422, 110, { converted: s1Converted })}
      ${turnCard(T.t3, 24, 310, 422, 110, { converted: s1Converted })}
      ${turnCard(T.t4, 24, 430, 422, 110, { converted: s1Converted })}
    </div>
    <div class="frame-summary">${frameSummary(s1, 4, s1Converted)}</div>
  </div>

  <div class="frame ${s2Converted ? 'converted-frame' : 's2'} ${s2Collapsed ? 'collapsed' : ''}"
       style="left:960px;top:56px;width:300px;height:${s2Collapsed ? 86 : 430}px" data-session-group="s2">
    ${frameHeadV3(s2, 's2', s2Converted, 3)}
    <div class="frame-body">
      ${turnCard(T.u1, 24, 70, 252, 110, { root: true, converted: s2Converted })}
      ${turnCard(T.a2, 24, 190, 252, 110, { converted: s2Converted })}
      ${turnCard(T.pending, 24, 310, 252, 110, { converted: s2Converted })}
    </div>
    <div class="frame-summary">${frameSummary(s2, 3, s2Converted)}</div>
  </div>

  <div class="frame ${s3Converted ? 'converted-frame' : 's3'} ${s3Collapsed ? 'collapsed' : ''}"
       style="left:540px;top:56px;width:380px;height:${s3Collapsed ? 86 : 310}px" data-session-group="s3">
    ${frameHeadV3(s3, 's3', s3Converted, 2)}
    <div class="frame-body">
      ${turnCard(T.f1, 24, 70, 332, 110, { fork: true, converted: s3Converted })}
      ${turnCard(T.f2, 24, 190, 332, 110, { converted: s3Converted })}
    </div>
    <div class="frame-summary">${frameSummary(s3, 2, s3Converted)}</div>
  </div>

  <div class="frame converted-frame ${s4Collapsed ? 'collapsed' : ''}"
       style="left:540px;top:390px;width:380px;height:${s4Collapsed ? 86 : 300}px" data-session-group="s4">
    ${frameHeadV3(S4, 's4', true, 2)}
    <div class="frame-body">
      ${turnCard(T.r1, 24, 70, 332, 110, { converted: true })}
      ${turnCard(T.r2, 24, 190, 332, 110, { converted: true })}
    </div>
    <div class="frame-summary">${frameSummary(S4, 2, true)}</div>
  </div>

  ${convCard(24, 640, 300, 140)}
  ${noteCard(960, 520, 300, 120)}
  `;
}

/* ---------- B. SPINE (rejected v2 comparison) ---------- */

function freezeLink(s) {
  return s.key === 's4' ? '' :
    `<button class="freeze-link" data-noop title="v2 对照：转换入口">▣ 转为 compiled context</button>`;
}

function spineHead(s, x, y, w, sid) {
  return `<div class="spine-head" style="left:${x}px;top:${y}px;width:${w}px" data-collapse="${sid}">
      <span class="status-dot dot-${s.status}"></span>
      <div style="min-width:0">
        <div class="spine-title">${s.title}</div>
        <div style="font-size:9.5px;color:var(--ink-faint);margin-top:2px">${[s.provider, s.cwd].filter(Boolean).join(' · ')}</div>
      </div>
      <span class="spacer"></span>
      <div style="text-align:right">
        <div style="font-size:9.5px;color:var(--ink-muted)">${s.statusLabel}</div>
        <div style="font-size:9.5px;color:var(--ink-faint)">${s.cost} · ${s.ctx}</div>
        ${freezeLink(s)}
      </div>
      <button class="frame-collapse" aria-label="折叠会话">▾</button>
    </div>`;
}

function renderB() {
  const paths = [
    path('M272,102 L272,564', 'cont', 's1'),
    path('M422,278 C540,278 600,160 638,129', 'fork', 's3', { x: 530, y: 225, text: '分支 → 新会话' }),
    path('M1105,102 L1105,444', 'cont', 's2'),
    path('M1105,740 L1105,446', 'inject', 's2', { x: 1105, y: 585, text: '注入 · 一次性（#4）', cls: 'cross' }),
    path('M272,564 C272,594 240,594 240,618', 'ref', 's1', { x: 256, y: 590, text: '引用', cls: 'cross' }),
    path('M785,146 L785,374', 'cont', 's3'),
  ];

  return svg(paths) + `
  <div class="spine-session" data-session-group="s1">
    <div class="spine-line" style="left:271px;top:102px;height:462px"></div>
    <div class="spine-card">${turnCard(T.t1, 122, 108, 300, 108)}</div>
    <div class="spine-card">${turnCard(T.t2, 122, 224, 300, 108)}</div>
    <div class="spine-card">${turnCard(T.t3, 122, 340, 300, 108)}</div>
    <div class="spine-card">${turnCard(T.t4, 122, 456, 300, 108)}</div>
    <div class="spine-cap" style="left:272px;top:108px"></div>
    ${spineHead(S1, 72, 40, 470, 's1')}
  </div>

  <div class="spine-session" data-session-group="s2">
    <div class="spine-line s2" style="left:1104px;top:102px;height:342px"></div>
    <div class="spine-card">${turnCard(T.u1, 960, 112, 290, 108)}</div>
    <div class="spine-card">${turnCard(T.a2, 960, 224, 290, 108)}</div>
    <div class="spine-card">${turnCard(T.pending, 960, 336, 290, 108)}</div>
    <div class="spine-cap s2" style="left:1105px;top:108px"></div>
    ${spineHead(S2, 950, 40, 310, 's2')}
  </div>

  <div class="spine-session" data-session-group="s3">
    <div class="spine-line s3" style="left:784px;top:126px;height:268px"></div>
    <div class="spine-card" style="left:640px;top:112px;width:290px">${inheritStrip(0, 0, 290)}</div>
    <div class="spine-card">${turnCard(T.f1, 640, 150, 290, 108)}</div>
    <div class="spine-card">${turnCard(T.f2, 640, 266, 290, 108)}</div>
    <div class="spine-cap s3" style="left:785px;top:132px"></div>
    ${spineHead(S3, 620, 40, 320, 's3')}
  </div>

  <div class="converted-group" style="left:620px;top:600px;width:330px" data-session-group="s4">
    <div class="converted-head" data-collapse="s4">
      <span class="status-dot dot-idle"></span>
      <span class="converted-title">${S4.title}</span>
      <span class="spacer"></span>
      <span class="frame-meta">画布管理</span>
    </div>
    ${convertedCard(0, 30, 330, 120)}
    <div class="converted-summary" style="display:none">2 个节点 · 12.4k tok · 可编辑</div>
  </div>

  ${noteCard(960, 740, 300, 110)}
  ${convCard(80, 620, 320, 140)}
  `;
}

/* ---------- C. RIBBON (rejected v2 comparison) ---------- */

function laneRail(s, sid) {
  return `<div class="lane-rail" data-collapse="${sid}">
      <div class="lane-title">${s.title}</div>
      <div class="lane-meta">${s.key === 's4' ? 'compiled context · 12.4k tok · 画布管理' : [s.provider, s.cwd].filter(Boolean).join(' · ')}</div>
      <div class="lane-live">${dot(s.status)} ${s.statusLabel}${s.key === 's4' ? '' : ' · ' + s.cost}</div>
      <div class="lane-meta">${s.source}${s.ctx && !['s3', 's4'].includes(s.key) ? ' · ' + s.ctx : ''}</div>
      ${freezeLink(s)}
      <button class="frame-collapse" style="align-self:flex-start;margin-top:auto" aria-label="折叠会话">▾ 折叠</button>
    </div>`;
}

function renderC() {
  const paths = [
    path('M404,131 L428,131', 'cont', 's1'),
    path('M598,131 L622,131', 'cont', 's1'),
    path('M792,131 L816,131', 'cont', 's1'),
    path('M986,131 L1022,131', 'ref', 's1'),
    path('M514,186 C514,250 416,240 416,284', 'fork', 's3', { x: 470, y: 232, text: '分支 → 新会话' }),
    path('M404,385 L428,385', 'cont', 's3'),
    path('M404,563 L428,563', 'cont', 's2'),
    path('M598,563 L622,563', 'cont', 's2'),
    path('M1012,563 L794,563', 'inject', 's2', { x: 903, y: 545, text: '注入 · 一次性（#4）', cls: 'cross' }),
  ];

  return svg(paths) + `
  <div class="lane s1" style="top:56px;height:200px" data-session-group="s1">
    ${laneRail(S1, 's1')}
    <div class="lane-track">
      ${turnCard(T.t1, 0, 20, 168, 110)}
      ${turnCard(T.t2, 194, 20, 168, 110)}
      ${turnCard(T.t3, 388, 20, 168, 110)}
      ${turnCard(T.t4, 582, 20, 168, 110)}
      ${convCard(790, 20, 218, 130)}
    </div>
    <div class="lane-summary">4 轮 · 1 个引用 · 运行中</div>
  </div>

  <div class="lane s3" style="top:272px;height:200px" data-session-group="s3">
    ${laneRail(S3, 's3')}
    <div class="lane-track">
      ${inheritStrip(0, 16, 360)}
      ${turnCard(T.f1, 0, 58, 168, 110)}
      ${turnCard(T.f2, 194, 58, 168, 110)}
    </div>
    <div class="lane-summary">本会话 2 轮 + 2 轮继承前缀 · 从 #2 分支 · 等待审批</div>
  </div>

  <div class="lane s2" style="top:488px;height:250px" data-session-group="s2">
    ${laneRail(S2, 's2')}
    <div class="lane-track">
      ${turnCard(T.u1, 0, 20, 168, 110)}
      ${turnCard(T.a2, 194, 20, 168, 110)}
      ${turnCard(T.pending, 388, 20, 168, 110)}
    </div>
    <div class="lane-extra">${noteCard(778, 20, 218, 110)}</div>
    <div class="lane-summary">2 轮 + 1 个待输入轮次 · 有材料待注入 · 空闲</div>
  </div>

  <div class="lane s4" style="top:754px;height:120px" data-session-group="s4">
    ${laneRail(S4, 's4')}
    <div class="lane-track">
      ${convertedCard(0, 16, 520, 88, true)}
    </div>
    <div class="lane-summary">2 个节点 · 12.4k tok · 可编辑</div>
  </div>
  `;
}

/* ---------- shell ---------- */

const world = document.getElementById('world');
const worldWrap = document.getElementById('worldWrap');
const canvasSub = document.getElementById('canvasSub');
const variantName = document.getElementById('variantName');
const variantKey = document.getElementById('variantKey');
const variantBanner = document.getElementById('variantBanner');
const sidebarList = document.getElementById('sidebarList');
const importPop = document.getElementById('importPop');
const importBody = document.getElementById('importBody');

const params = new URLSearchParams(location.search);
let variant = (params.get('variant') || 'A').toUpperCase();
if (!VARIANTS.some((v) => v.key === variant)) variant = 'A';
let zoomMode = params.get('zoom') === 'map' ? 'map' : 'work';
let selectedNode = null;

/* v3 review state: collapse and in-place conversion are per session. */
const collapsed = new Set((params.get('collapsed') || '').split(',').filter(Boolean));
const converted = new Set(['s4', ...(params.get('converted') || '').split(',').filter(Boolean)]);

function renderSidebar() {
  sidebarList.innerHTML = SIDE_SESSIONS.map((s) => `
    <div class="side-row ${s.imported ? 'is-imported' : ''}">
      <div class="side-title">${s.title}</div>
      <div class="side-meta">${s.meta}</div>
      <button class="side-import" data-import="${s.id}" ${s.imported ? 'disabled' : ''}>${s.imported ? '已在画布' : '导入到画布'}</button>
    </div>`).join('');
  importBody.innerHTML = SIDE_SESSIONS.filter((s) => !s.imported).map((s) => `
    <div class="import-item">
      <span class="grow"><div class="t">${s.title}</div><div class="m">${s.meta}</div></span>
      <button class="mini-btn" data-import="${s.id}">导入</button>
    </div>`).join('') || '<div class="import-item"><span class="grow"><div class="t">全部已导入</div></span></div>';
}

function render() {
  const v = VARIANTS.find((x) => x.key === variant);
  variantKey.textContent = v.key;
  variantName.textContent = v.name;
  world.innerHTML = variant === 'A' ? renderA() : variant === 'B' ? renderB() : renderC();
  world.classList.toggle('map-mode', zoomMode === 'map');
  document.querySelectorAll('.zoom-btn').forEach((b) => b.classList.toggle('is-on', b.dataset.zoom === zoomMode));
  canvasSub.textContent = zoomMode === 'map' ? `${v.name} · 地图层 · 只保留轮次标题与分组` : `${v.name} · 工作层 · 细节可见`;
  variantBanner.hidden = variant === 'A';
  if (variant !== 'A') {
    variantBanner.textContent = '已否决的 v2 结构对照：只看分组骨架。继承前缀、虚线分支和单张转换卡均已被 A 取代；请按默认的 Frame 分区评审。';
  }
  applyScale();
  const q = new URLSearchParams();
  q.set('variant', variant);
  if (zoomMode === 'map') q.set('zoom', 'map');
  const convKeys = [...converted].filter((k) => k !== 's4');
  if (convKeys.length) q.set('converted', convKeys.join(','));
  if (collapsed.size) q.set('collapsed', [...collapsed].join(','));
  history.replaceState(null, '', `?${q.toString()}`);
}

function applyScale() {
  const stage = document.getElementById('stage');
  const fit = Math.max(0.55, Math.min(1, (stage.clientWidth - 56) / 1280, (stage.clientHeight - 120) / 900));
  const scale = fit * (zoomMode === 'map' ? 0.86 : 1);
  world.style.transform = scale === 1 ? 'none' : `scale(${scale})`;
  worldWrap.style.width = `${1280 * scale + 40}px`;
  worldWrap.style.height = `${900 * scale + 56}px`;
}
window.addEventListener('resize', applyScale);

function setVariant(next) {
  variant = next;
  selectedNode = null;
  render();
}

function setZoom(mode) {
  zoomMode = mode;
  world.classList.toggle('map-mode', mode === 'map');
  document.querySelectorAll('.zoom-btn').forEach((b) => b.classList.toggle('is-on', b.dataset.zoom === mode));
  canvasSub.textContent = mode === 'map'
    ? `${VARIANTS.find((x) => x.key === variant).name} · 地图层 · 只保留轮次标题与分组`
    : `${VARIANTS.find((x) => x.key === variant).name} · 工作层 · 细节可见`;
  applyScale();
}

/* interactions */
document.getElementById('prevVariant').addEventListener('click', () => {
  const i = VARIANTS.findIndex((v) => v.key === variant);
  setVariant(VARIANTS[(i + VARIANTS.length - 1) % VARIANTS.length].key);
});
document.getElementById('nextVariant').addEventListener('click', () => {
  const i = VARIANTS.findIndex((v) => v.key === variant);
  setVariant(VARIANTS[(i + 1) % VARIANTS.length].key);
});
document.querySelectorAll('.zoom-btn').forEach((b) => b.addEventListener('click', () => setZoom(b.dataset.zoom)));

document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const i = VARIANTS.findIndex((v) => v.key === variant);
    const step = e.key === 'ArrowRight' ? 1 : -1;
    setVariant(VARIANTS[(i + step + VARIANTS.length) % VARIANTS.length].key);
  }
});

world.addEventListener('click', (e) => {
  if (e.target.closest('[data-noop]')) {
    e.stopPropagation();
    return;
  }

  const convert = e.target.closest('[data-convert]');
  if (convert && variant === 'A') {
    e.stopPropagation();
    converted.add(convert.dataset.convert);
    render();
    return;
  }

  const collapse = e.target.closest('[data-collapse]');
  if (collapse) {
    e.stopPropagation();
    const sid = collapse.dataset.collapse;
    if (variant === 'A') {
      if (collapsed.has(sid)) collapsed.delete(sid); else collapsed.add(sid);
      render();
      return;
    }
    const group = world.querySelector(`[data-session-group="${sid}"]`);
    if (!group) return;
    group.classList.toggle('collapsed');
    world.querySelectorAll(`[data-sess~="${sid}"]`).forEach((n) => n.classList.toggle('is-hidden', group.classList.contains('collapsed')));
    return;
  }

  const node = e.target.closest('.node');
  if (node) {
    if (selectedNode) selectedNode.classList.remove('is-selected');
    selectedNode = node;
    node.classList.add('is-selected');
  }
});

document.getElementById('importBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  importPop.hidden = !importPop.hidden;
});
document.addEventListener('click', (e) => {
  if (!importPop.hidden && !importPop.contains(e.target) && e.target.id !== 'importBtn') importPop.hidden = true;
});
document.body.addEventListener('click', (e) => {
  const b = e.target.closest('[data-import]');
  if (!b) return;
  const s = SIDE_SESSIONS.find((x) => x.id === b.dataset.import);
  if (s) { s.imported = true; renderSidebar(); importPop.hidden = true; }
});
document.getElementById('newSessionBtn').addEventListener('click', () => {
  // Placeholder for ticket #15.
  alert('新建会话流程属于「原型：新建会话与 provider 选择」(ticket #15)，本原型不展开。');
});

renderSidebar();
render();
