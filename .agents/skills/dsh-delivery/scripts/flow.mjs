// dsh-delivery 纯调度器：无 Node 依赖、无 IO，仅做建图/推进/返工。
// 实际派工由主模型按 ready 列表用 Agent 完成；本文件不请求模型、不执行 shell、不读写状态文件。

const MODES = ['feature', 'fix', 'analyze'];
const AREAS = ['ui', 'api', 'data', 'agent', 'knowledge', 'harness', 'plugin', 'training', 'ops', 'security'];
// 这些 area 在三项通用验证（review/standard/test）全过后还需 ai-eval 真评
const AI_EVAL_AREAS = ['agent', 'knowledge', 'harness', 'training'];
const EVENT_STATUSES = ['PASS', 'FAIL', 'BLOCKED', 'REOPEN'];

// area → build:<area> 的岗位短名（role 前缀 dsh- 在建图时统一拼上）
const AREA_ROLES = {
  ui: 'frontend-engineer',
  api: 'backend-engineer',
  data: 'data-architect',
  agent: 'agent-engineer',
  knowledge: 'knowledge-engineer',
  harness: 'harness-engineer',
  plugin: 'plugin-engineer',
  training: 'training-engineer',
  ops: 'devops-engineer',
  security: 'security-architect',
};

/** 仅认自身属性，原型链上的字段不能顶替输入。 */
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** 校验并规范化输入；非法即抛错，错误信息为固定文案、不携带任何用户值。返回 {mode, areas(去重), events}。 */
function normalize(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('输入必须是对象');
  if (!hasOwn(input, 'mode') || !hasOwn(input, 'areas')) throw new Error('输入缺少必填字段 mode/areas');
  const { mode, areas } = input;
  if (typeof mode !== 'string' || !MODES.includes(mode)) throw new Error('mode 非法');
  if (!Array.isArray(areas) || areas.some((a) => typeof a !== 'string' || !AREAS.includes(a))) throw new Error('areas 必须是限定集合内的字符串数组');
  const uniqueAreas = [...new Set(areas)];
  if (mode !== 'analyze' && uniqueAreas.length < 1) throw new Error('非 analyze 模式至少需要 1 项 area');
  let list = [];
  if (hasOwn(input, 'events')) {
    if (!Array.isArray(input.events)) throw new Error('events 必须是数组，缺省才视为 []');
    list = input.events;
  }
  for (const event of list) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('每个事件必须是对象 {id,status,evidence}');
    if (!hasOwn(event, 'id') || typeof event.id !== 'string' || !event.id) throw new Error('事件 id 必须是非空字符串');
    if (!hasOwn(event, 'status') || typeof event.status !== 'string' || !EVENT_STATUSES.includes(event.status)) throw new Error('事件 status 非法');
    if (!hasOwn(event, 'evidence') || typeof event.evidence !== 'string' || !event.evidence.trim()) throw new Error('事件 evidence 必须是非空字符串');
  }
  return { mode, areas: uniqueAreas, events: list };
}

/** 按模式与 areas 构建 DAG：id → {id,needs,executor,role,status,evidence}。 */
function buildGraph(mode, areas) {
  const nodes = new Map();
  const add = (id, needs, executor, role) => nodes.set(id, { id, needs, executor, role, status: null, evidence: null });

  add('inspect', [], 'searcher', 'dsh-system-architect');
  if (mode === 'analyze') {
    add('analysis', ['inspect'], 'main', 'dsh-chief-architect');
    return nodes;
  }
  // fix：reproduce 处于 inspect 之后、design 之前（挂在 scope 前面）
  if (mode === 'fix') {
    add('reproduce', ['inspect'], 'runner', 'dsh-test-engineer');
    add('scope', ['reproduce'], 'main', 'dsh-product-manager');
  } else {
    add('scope', ['inspect'], 'main', 'dsh-product-manager');
  }
  add('design', ['scope'], 'main', 'dsh-chief-architect');
  add('cases', ['scope'], 'main', 'dsh-test-manager');

  const buildIds = areas.map((area) => {
    add(`build:${area}`, ['design', 'cases'], 'coder', `dsh-${AREA_ROLES[area]}`);
    return `build:${area}`;
  });
  const gate = ['review', 'standard', 'test'];
  add('review', buildIds, 'searcher', 'dsh-code-reviewer');
  add('standard', buildIds, 'runner', 'dsh-dev-manager');
  add('test', buildIds, 'runner', 'dsh-test-engineer');

  const needsAccept = [...gate];
  const needAiEval = areas.some((area) => AI_EVAL_AREAS.includes(area));
  if (areas.includes('ui')) {
    add('ui-test', gate, 'main', 'dsh-test-manager');
    needsAccept.push('ui-test');
    if (needAiEval) {
      // 两者都要时 ui-test → ai-eval 串行
      add('ai-eval', ['ui-test'], 'runner', 'dsh-ai-evaluator');
      needsAccept.push('ai-eval');
    }
  } else if (needAiEval) {
    add('ai-eval', gate, 'runner', 'dsh-ai-evaluator');
    needsAccept.push('ai-eval');
  }
  add('accept', needsAccept, 'main', 'dsh-cto');
  return nodes;
}

/** 依赖全部 PASS 且自身尚无结论的节点视为就绪；FAIL/BLOCKED 各自归数组，不进 ready。 */
function isReady(nodes, node) {
  return node.status === null && node.needs.every((id) => nodes.get(id).status === 'PASS');
}

/** REOPEN：重开该节点并递归清除全部后继的证据，无关分支保留。 */
function clearDownstream(nodes, rootId) {
  const children = new Map();
  for (const node of nodes.values())
    for (const dep of node.needs) (children.get(dep) ?? children.set(dep, []).get(dep)).push(node.id);
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const node = nodes.get(queue.shift());
    node.status = null;
    node.evidence = null;
    for (const child of children.get(node.id) ?? [])
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
  }
}

/** 按序应用一个事件；非就绪/不可重试的节点抛错，不自动重试。 */
function applyEvent(nodes, event) {
  const node = nodes.get(event.id);
  if (!node) throw new Error('未知节点');
  if (event.status === 'REOPEN') {
    if (node.status === null) throw new Error(`节点未尝试过，无法 REOPEN：${event.id}`);
    clearDownstream(nodes, event.id);
    return;
  }
  const retryable = node.status === 'FAIL' || node.status === 'BLOCKED'; // 允许同节点重试改为 PASS
  if (!isReady(nodes, node) && !retryable) throw new Error(`节点不就绪，不能记录事件：${event.id}`);
  node.status = event.status;
  node.evidence = event.evidence;
}

/** 汇总输出：{state,tasks,ready,failed,blocked}；终态只有 accept/analysis PASS 才达成。 */
function summarize(mode, nodes) {
  const list = [...nodes.values()];
  const failed = list.filter((n) => n.status === 'FAIL').map((n) => n.id);
  const blocked = list.filter((n) => n.status === 'BLOCKED').map((n) => n.id);
  const ready = list
    .filter((n) => isReady(nodes, n))
    .map((n) => n.id)
    .slice(0, 8);
  const terminal = mode === 'analyze' ? 'analysis' : 'accept';
  let state = 'ACTIVE';
  if (nodes.get(terminal).status === 'PASS') state = mode === 'analyze' ? 'ANALYZED' : 'DELIVERABLE';
  else if (failed.length) state = 'FAILED';
  else if (blocked.length) state = 'BLOCKED';
  return {
    state,
    tasks: list.map(({ id, needs, executor, role }) => ({ id, needs, executor, role })),
    ready,
    failed,
    blocked,
  };
}

/** 入口：input={mode,areas,events?} → {state,tasks,ready,failed,blocked}。非法输入抛错。 */
export function evaluate(input) {
  const { mode, areas, events } = normalize(input);
  const nodes = buildGraph(mode, areas);
  for (const event of events) applyEvent(nodes, event);
  return summarize(mode, nodes);
}
