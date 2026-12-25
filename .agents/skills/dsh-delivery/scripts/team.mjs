// dsh-delivery 严格重放动作调度器：纯计算、无 IO；事件按 attempt 严格重放，
// 复用 flow.evaluate 对已完成事件算图，输出原图 tasks、inFlight 与下一步 actions。
import { evaluate } from './flow.mjs';

const RUN_RE = /^R[1-9]\d*$/;
const AGENT_RE = /^A[1-9]\d*$/;
const EVIDENCE_RE = /^E[1-9]\d*$/;
const MAIN = 'main';
const MAX_IN_FLIGHT = 8;
const MODES = ['feature', 'fix', 'analyze'];
const AREAS = ['ui', 'api', 'data', 'agent', 'knowledge', 'harness', 'plugin', 'training', 'ops', 'security'];
const EVENT_STATUSES = ['START', 'PASS', 'FAIL', 'BLOCKED', 'REOPEN'];
const EVENT_KEYS = ['id', 'status', 'attempt', 'actor', 'evidence'];
const INPUT_KEYS = ['run', 'mode', 'areas', 'events'];
// 验证闸门失败必须由主控判因后重开对应 build 或复验，不能直接重试或验收
const VERIFY_IDS = ['review', 'standard', 'test', 'ui-test', 'ai-eval'];
const SUBAGENT_TYPES = {
  searcher: 'glm53-flash-searcher',
  runner: 'glm53-flash-runner',
  coder: 'glm53-flash-coder',
  writer: 'glm53-flash-writer',
};

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const fail = (message) => {
  throw new Error(message);
};

/** 严格输入校验：仅受控字段，错误文案固定不回显输入值。 */
function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('输入必须是对象');
  for (const key of Object.keys(input)) if (!INPUT_KEYS.includes(key)) fail('输入包含未受控字段');
  for (const key of INPUT_KEYS) if (!hasOwn(input, key)) fail('输入缺少必填字段');
  if (typeof input.run !== 'string' || !RUN_RE.test(input.run)) fail('run 非法');
  if (typeof input.mode !== 'string' || !MODES.includes(input.mode)) fail('mode 非法');
  if (!Array.isArray(input.areas)) fail('areas 非法');
  for (const area of input.areas) if (typeof area !== 'string' || !AREAS.includes(area)) fail('areas 非法');
  if (!Array.isArray(input.events)) fail('events 非法');
  return input;
}

/** 单个事件形状校验；START 不带 evidence，其余必须带受控证据编号。 */
export function validateEventShape(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) fail('事件必须是对象');
  for (const key of Object.keys(event)) if (!EVENT_KEYS.includes(key)) fail('事件包含未受控字段');
  if (typeof event.id !== 'string' || !event.id) fail('事件 id 非法');
  if (typeof event.status !== 'string' || !EVENT_STATUSES.includes(event.status)) fail('事件 status 非法');
  if (typeof event.attempt !== 'string') fail('事件 attempt 非法');
  if (typeof event.actor !== 'string' || (event.actor !== MAIN && !AGENT_RE.test(event.actor))) fail('事件 actor 非法');
  if (event.status === 'START') {
    if (hasOwn(event, 'evidence')) fail('START 事件不带 evidence');
    return;
  }
  if (typeof event.evidence !== 'string' || !EVIDENCE_RE.test(event.evidence)) fail('事件 evidence 非法');
}

function computeGraph(mode, areas, events) {
  try {
    return evaluate({ mode, areas, events });
  } catch {
    throw new Error('图计算失败');
  }
}

function createNodes(tasks) {
  const nodes = new Map();
  for (const task of tasks) {
    nodes.set(task.id, {
      id: task.id,
      needs: task.needs,
      executor: task.executor,
      role: task.role,
      status: null,
      evidence: null,
      inFlight: null,
      attemptCount: 0,
      lastActor: null,
      lastCompletedAttempt: null,
      forceOriginal: false,
    });
  }
  return nodes;
}

function createState() {
  return { actorTypes: new Map(), busy: new Map(), implemented: new Map(), evidence: new Set(), inFlightCount: 0 };
}

export function depsPass(nodes, node) {
  return node.needs.every((id) => nodes.get(id).status === 'PASS');
}

/** 收集节点全部上游节点（不含自身），用于历史实现者冲突判定。 */
function upstreamIds(nodes, node) {
  const seen = new Set();
  const stack = [...node.needs];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const dep = nodes.get(id);
    for (const need of dep.needs) if (!seen.has(need)) stack.push(need);
  }
  return seen;
}

function actorImplementedUpstream(actor, node, nodes, state) {
  const built = state.implemented.get(actor);
  if (!built) return false;
  for (const id of upstreamIds(nodes, node)) if (built.has(id)) return true;
  return false;
}

/** 收集某节点及其全部后继，用于 REOPEN 清除。 */
function collectAffected(nodes, rootId) {
  const children = new Map();
  for (const node of nodes.values()) {
    for (const need of node.needs) {
      if (!children.has(need)) children.set(need, []);
      children.get(need).push(node.id);
    }
  }
  const affected = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    for (const child of children.get(id) ?? []) {
      if (!affected.has(child)) {
        affected.add(child);
        queue.push(child);
      }
    }
  }
  return affected;
}

function applyStart(nodes, state, node, event, run) {
  if (node.status === 'BLOCKED') fail('受阻节点须先由主控解除');
  if (node.inFlight || node.status === 'IN_FLIGHT' || node.status === 'PASS') fail('节点当前不可开工');
  if (node.status === 'FAIL' && VERIFY_IDS.includes(node.id)) fail('验证失败须由主控先 REOPEN');
  if (node.status !== null && node.status !== 'FAIL') fail('节点当前不可开工');
  if (!depsPass(nodes, node)) fail('节点依赖未就绪');
  if (event.attempt !== `${run}/${node.id}/${node.attemptCount + 1}`) fail('START attempt 不匹配');
  if (node.executor === MAIN) {
    if (event.actor !== MAIN) fail('主控节点须由 main 开工');
  } else {
    if (!AGENT_RE.test(event.actor)) fail('执行节点须由真实 agent 开工');
    if (VERIFY_IDS.includes(node.id) && actorImplementedUpstream(event.actor, node, nodes, state)) fail('历史实现者不得验自己');
    if (state.busy.has(event.actor)) fail('actor 正忙');
    const usedType = state.actorTypes.get(event.actor);
    if (usedType && usedType !== node.executor) fail('actor 不得跨工种复用');
  }
  if (node.forceOriginal && event.actor !== node.lastActor) fail('返工须由原 actor 承接');
  if (state.inFlightCount >= MAX_IN_FLIGHT) fail('在途任务已达上限');
  node.status = 'IN_FLIGHT';
  node.inFlight = { attempt: event.attempt, actor: event.actor };
  node.attemptCount += 1;
  node.lastActor = event.actor;
  state.actorTypes.set(event.actor, node.executor);
  if (event.actor !== MAIN) state.busy.set(event.actor, node.id);
  if (node.executor !== MAIN && node.id.startsWith('build:')) {
    if (!state.implemented.has(event.actor)) state.implemented.set(event.actor, new Set());
    state.implemented.get(event.actor).add(node.id);
  }
  state.inFlightCount += 1;
}

function applyComplete(state, node, event) {
  if (!node.inFlight) fail('节点无在途任务');
  if (event.attempt !== node.inFlight.attempt) fail('attempt 与在途不匹配');
  if (event.actor !== node.inFlight.actor) fail('actor 与在途不匹配');
  node.status = event.status;
  node.evidence = event.evidence;
  node.lastCompletedAttempt = node.inFlight.attempt;
  node.forceOriginal = event.status === 'FAIL';
  const actor = node.inFlight.actor;
  node.inFlight = null;
  if (actor !== MAIN) state.busy.delete(actor);
  state.inFlightCount -= 1;
}

function applyReopen(nodes, node, event) {
  if (event.actor !== MAIN) fail('REOPEN 须由 main 发起');
  if (node.inFlight || node.status === 'IN_FLIGHT' || node.status === null) fail('节点当前不可 REOPEN');
  if (event.attempt !== node.lastCompletedAttempt) fail('REOPEN 须指向最近已完结 attempt');
  const wasFail = node.status === 'FAIL';
  const affected = collectAffected(nodes, node.id);
  for (const id of affected) {
    const item = nodes.get(id);
    if (item.inFlight || item.status === 'IN_FLIGHT') fail('受影响节点仍有在途任务');
  }
  // 受阻下游保持锁住：须由主控先以新证据 REOPEN 该节点明确解除，才能重开祖先
  for (const id of affected) {
    if (id !== node.id && nodes.get(id).status === 'BLOCKED') fail('受阻下游须先由主控明确解除');
  }
  // 验证闸门失败后的复验重开，不在其他验证仍在途时进行
  if (wasFail && VERIFY_IDS.includes(node.id)) {
    for (const verifyId of VERIFY_IDS) {
      if (verifyId === node.id) continue;
      const other = nodes.get(verifyId);
      if (other && (other.inFlight || other.status === 'IN_FLIGHT')) fail('其他验证仍在途');
    }
  }
  // 保留 attemptCount、lastActor、历史实现者记录，仅清状态与证据
  for (const id of affected) {
    const item = nodes.get(id);
    item.status = null;
    item.evidence = null;
    item.inFlight = null;
    item.forceOriginal = false;
  }
}

function applyEvent(nodes, state, event, run) {
  const node = nodes.get(event.id);
  if (!node) fail('事件节点不存在');
  if (event.status === 'START') return applyStart(nodes, state, node, event, run);
  if (event.status === 'REOPEN') return applyReopen(nodes, node, event);
  return applyComplete(state, node, event);
}

function replay(nodes, events, run) {
  const state = createState();
  for (const event of events) {
    validateEventShape(event);
    if (event.status !== 'START' && state.evidence.has(event.evidence)) fail('证据编号重复');
    applyEvent(nodes, state, event, run);
    if (event.status !== 'START') state.evidence.add(event.evidence);
  }
  return state;
}

function collectInFlight(nodes, tasks) {
  const list = [];
  for (const task of tasks) {
    const node = nodes.get(task.id);
    if (node.inFlight) {
      list.push({ id: node.id, attempt: node.inFlight.attempt, actor: node.inFlight.actor, role: node.role, executor: node.executor });
    }
  }
  return list;
}

/** 按依赖推导未截断就绪（不受 evaluate 的 ready 截断与在途影响）。 */
function collectReady(nodes, tasks) {
  const ready = [];
  for (const task of tasks) {
    const node = nodes.get(task.id);
    if (node.status === null && !node.inFlight && depsPass(nodes, node)) ready.push(node);
  }
  return ready;
}

/** 判断原 actor 能否继续承接该节点（不忙、同工种、非历史实现者验自己）。 */
function reuseActor(node, state, nodes) {
  const actor = node.lastActor;
  if (!actor || actor === MAIN || !AGENT_RE.test(actor)) return null;
  if (state.busy.has(actor)) return null;
  if (state.actorTypes.get(actor) !== node.executor) return null;
  if (VERIFY_IDS.includes(node.id) && actorImplementedUpstream(actor, node, nodes, state)) return null;
  return actor;
}

function nextAttempt(run, node) {
  return `${run}/${node.id}/${node.attemptCount + 1}`;
}

function readyAction(node, run, state, nodes) {
  const attempt = nextAttempt(run, node);
  if (node.executor === MAIN) return { type: 'MAIN', id: node.id, attempt, role: node.role, executor: MAIN, kind: 'work' };
  const actor = reuseActor(node, state, nodes);
  if (actor) return { type: 'SendMessage', id: node.id, attempt, role: node.role, executor: node.executor, actor };
  // FAIL 未经 REOPEN 的返工强制原 actor；REOPEN 后原 actor 不可用则派新 Agent
  if (node.forceOriginal) return null;
  return {
    type: 'Agent',
    id: node.id,
    attempt,
    role: node.role,
    executor: node.executor,
    subagent_type: SUBAGENT_TYPES[node.executor],
  };
}

/** FAIL 返工动作；验证闸门失败只交主控判因（重开对应 build 或复验）。 */
function failAction(node, run, state, nodes) {
  if (VERIFY_IDS.includes(node.id)) {
    return {
      consumesSlot: false,
      action: { type: 'MAIN', id: node.id, attempt: node.lastCompletedAttempt, role: node.role, executor: MAIN, kind: 'judge' },
    };
  }
  if (node.executor === MAIN) {
    return {
      consumesSlot: true,
      action: { type: 'MAIN', id: node.id, attempt: nextAttempt(run, node), role: node.role, executor: MAIN, kind: 'work' },
    };
  }
  const attempt = nextAttempt(run, node);
  const actor = reuseActor(node, state, nodes);
  if (actor) {
    return {
      consumesSlot: true,
      action: { type: 'SendMessage', id: node.id, attempt, role: node.role, executor: node.executor, actor },
    };
  }
  if (node.forceOriginal) return { consumesSlot: false, action: null };
  return {
    consumesSlot: true,
    action: {
      type: 'Agent',
      id: node.id,
      attempt,
      role: node.role,
      executor: node.executor,
      subagent_type: SUBAGENT_TYPES[node.executor],
    },
  };
}

function blockedAction(node) {
  return {
    type: 'BLOCKED',
    id: node.id,
    attempt: node.lastCompletedAttempt,
    role: node.role,
    executor: node.executor,
    actor: node.lastActor,
  };
}

function generateActions(nodes, state, tasks, run, graphState) {
  if (graphState === 'DELIVERABLE') return [{ type: 'DELIVER' }];
  if (graphState === 'ANALYZED') return [{ type: 'ANALYZED' }];
  const inFlight = collectInFlight(nodes, tasks);
  const readyIds = new Set(collectReady(nodes, tasks).map((node) => node.id));
  let slots = Math.max(0, MAX_IN_FLIGHT - inFlight.length);
  const actions = [];
  for (const task of tasks) {
    const node = nodes.get(task.id);
    if (node.inFlight) continue;
    if (node.status === 'FAIL') {
      const { consumesSlot, action } = failAction(node, run, state, nodes);
      if (!action) continue;
      if (!consumesSlot) {
        actions.push(action);
      } else if (slots > 0) {
        actions.push(action);
        slots -= 1;
      }
    } else if (node.status === 'BLOCKED') {
      actions.push(blockedAction(node));
    } else if (readyIds.has(node.id) && slots > 0) {
      const action = readyAction(node, run, state, nodes);
      if (action) {
        actions.push(action);
        slots -= 1;
      }
    }
  }
  if (actions.length === 0) {
    if (inFlight.length > 0) actions.push({ type: 'WAIT' });
    else {
      // 不变量：无在途、无非终态可派就绪时，actions 也绝不为空
      const stalled = tasks.map((t) => nodes.get(t.id)).find((n) => n.status === 'FAIL' || n.status === 'BLOCKED');
      if (stalled) {
        actions.push(stalled.status === 'BLOCKED'
          ? blockedAction(stalled)
          : { type: 'MAIN', id: stalled.id, attempt: nextAttempt(run, stalled), role: stalled.role, executor: MAIN, kind: 'work' });
      }
    }
  }
  return actions;
}

/** 入口：严格输入 {run,mode,areas,events} → {tasks,inFlight,actions}。非法输入抛固定错误。 */
export function drive(input) {
  const { run, mode, areas, events } = validateInput(input);
  const base = computeGraph(mode, areas, []);
  const nodes = createNodes(base.tasks);
  const state = replay(nodes, events, run);
  const completed = events
    .filter((event) => event.status !== 'START')
    .map((event) => ({ id: event.id, status: event.status, evidence: event.evidence }));
  const graph = computeGraph(mode, areas, completed);
  const inFlight = collectInFlight(nodes, graph.tasks);
  const actions = generateActions(nodes, state, graph.tasks, run, graph.state);
  return {
    state: graph.state,
    tasks: graph.tasks,
    ready: graph.ready,
    failed: graph.failed,
    blocked: graph.blocked,
    inFlight,
    actions,
  };
}
