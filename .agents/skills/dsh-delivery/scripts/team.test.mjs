// dsh-delivery 多人调度器合同测试：仅依据调度契约与不变量编写，不依赖 team.mjs 内部实现。
// 运行：node --test .agents/skills/dsh-delivery/scripts/team.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drive } from './team.mjs';

const CLI = fileURLToPath(new URL('./dispatch.mjs', import.meta.url));
const RUN = 'R1';
const SUBAGENT = {
  searcher: 'glm53-flash-searcher',
  runner: 'glm53-flash-runner',
  writer: 'glm53-flash-writer',
  coder: 'glm53-flash-coder',
};
const ALL_AREAS = [
  'ui', 'api', 'data', 'agent', 'knowledge',
  'harness', 'plugin', 'training', 'ops', 'security',
];
const ACTION_TYPES = new Set(['Agent', 'SendMessage', 'MAIN', 'WAIT', 'BLOCKED', 'DELIVER', 'ANALYZED']);
const DISPATCH_TYPES = new Set(['Agent', 'SendMessage', 'MAIN']);
const ACTOR = /^A[1-9]\d*$/;
let evidenceSeq = 0;
const nextEv = () => `E${++evidenceSeq}`;
const ATT = (id, n, run = RUN) => `${run}/${id}/${n}`;
const START = (id, actor, n = 1, run = RUN) => ({ id, status: 'START', attempt: ATT(id, n, run), actor });
const DONE = (id, status, actor, n = 1, evidence = nextEv(), run = RUN) => ({
  id, status, attempt: ATT(id, n, run), actor, evidence,
});

const flightId = (f) => (typeof f === 'string' ? f : f.id);
const flightIds = (res) => res.inFlight.map(flightId);
const dispatchActions = (res) => res.actions.filter((a) => DISPATCH_TYPES.has(a.type));
const originalActorOf = (action) => {
  for (const key of ['actor', 'originalActor', 'to', 'target']) {
    if (typeof action[key] === 'string') return action[key];
  }
  return undefined;
};
const rejects = (input) => assert.throws(() => drive(input));

function checkShape(res) {
  assert.ok(res && typeof res === 'object' && !Array.isArray(res), '返回必须是对象');
  assert.equal(typeof res.state, 'string', 'state 应为字符串');
  for (const key of ['tasks', 'ready', 'failed', 'blocked', 'inFlight', 'actions']) {
    assert.ok(Array.isArray(res[key]), `${key} 应为数组`);
  }
  const ids = new Set(res.tasks.map((t) => t.id));
  for (const key of ['ready', 'failed', 'blocked']) {
    assert.equal(new Set(res[key]).size, res[key].length, `${key} 不应重复`);
    for (const id of res[key]) assert.ok(ids.has(id), `${key} 中的 ${id} 不在 tasks 中`);
  }
  for (const t of res.tasks) {
    assert.equal(typeof t.id, 'string');
    assert.ok(Array.isArray(t.needs), `任务 ${t.id} 缺 needs 数组`);
    for (const n of t.needs) assert.ok(ids.has(n), `任务 ${t.id} 依赖不存在的 ${n}`);
    for (const key of ['executor', 'role']) assert.equal(typeof t[key], 'string', `任务 ${t.id} 缺 ${key}`);
  }
  for (const f of res.inFlight) {
    const id = flightId(f);
    assert.equal(typeof id, 'string', 'inFlight 条目缺 id');
    assert.ok(ids.has(id), `inFlight 中的 ${id} 不在 tasks 中`);
    if (typeof f === 'object' && f !== null) {
      if (f.attempt !== undefined) assert.equal(typeof f.attempt, 'string');
      if (f.actor !== undefined) assert.equal(typeof f.actor, 'string');
    }
  }
  for (const a of res.actions) {
    assert.ok(ACTION_TYPES.has(a.type), `未知动作类型 ${a.type}`);
    if (DISPATCH_TYPES.has(a.type)) {
      assert.equal(typeof a.id, 'string', `${a.type} 缺 id`);
      assert.equal(typeof a.attempt, 'string', `${a.type} 缺 attempt`);
      assert.equal(typeof a.role, 'string', `${a.type} 缺 role`);
      assert.equal(typeof a.executor, 'string', `${a.type} 缺 executor`);
      assert.ok(a.attempt.includes(`/${a.id}/`), `${a.type} 的 attempt ${a.attempt} 与 id ${a.id} 不匹配`);
    }
    if (a.type === 'Agent') {
      assert.equal(a.subagent_type, SUBAGENT[a.executor], `Agent ${a.id} 的 subagent_type 应与 executor 对应`);
      if (a.actor !== undefined) assert.match(a.actor, ACTOR, 'Agent 的 actor 若存在应为 A正整数');
    }
    if (a.type === 'MAIN') assert.equal(a.executor, 'main', 'MAIN 动作 executor 应为 main');
    if (a.type === 'SendMessage') {
      assert.match(originalActorOf(a) ?? '', ACTOR, 'SendMessage 应带原 actor（A正整数）');
      assert.notEqual(a.executor, 'main', 'SendMessage 应用于子代理返工');
    }
  }
  return res;
}

// 按 drive 返回的派工动作逐步 START+PASS，直到终态；记录每个任务动作与 actor。
function completeGraph({ run = RUN, mode, areas, initial = [], actorStart = 0 }) {
  const events = [...initial];
  const trace = [];
  const actorByTask = new Map();
  let actorSeq = actorStart;
  const stop = mode === 'analyze'
    ? (r) => r.state === 'ANALYZED'
    : (r) => r.state === 'DELIVERABLE';
  for (let step = 0; step < 120; step++) {
    const res = checkShape(drive({ run, mode, areas, events }));
    if (stop(res)) return { events, trace, actorByTask, res, actorSeq };
    const pending = dispatchActions(res);
    if (!pending.length) return { events, trace, actorByTask, res, actorSeq };
    const action = pending[0];
    let actor;
    if (action.type === 'MAIN') actor = 'main';
    else if (action.type === 'SendMessage') actor = originalActorOf(action);
    else actor = typeof action.actor === 'string' && ACTOR.test(action.actor)
      ? action.actor
      : `A${++actorSeq}`;
    if (action.type !== 'MAIN') assert.match(actor, ACTOR);
    const m = /^A(\d+)$/.exec(actor);
    if (m) actorSeq = Math.max(actorSeq, Number(m[1]));
    trace.push(action);
    actorByTask.set(action.id, actor);
    events.push({ id: action.id, status: 'START', attempt: action.attempt, actor });
    events.push({ id: action.id, status: 'PASS', attempt: action.attempt, actor, evidence: nextEv() });
  }
  throw new Error('completeGraph 超出步数上限');
}

test('fix 真实图到交付：按动作派工、角色执行者与依赖顺序完整，终态 DELIVERABLE', () => {
  const areas = ['ui', 'knowledge'];
  const { trace, res } = completeGraph({ run: RUN, mode: 'fix', areas });
  assert.equal(res.state, 'DELIVERABLE');
  assert.ok(res.actions.some((a) => a.type === 'DELIVER'), '交付终态应给出 DELIVER 动作');
  assert.ok(!res.actions.some((a) => a.type === 'ANALYZED'));
  assert.deepEqual(dispatchActions(res), [], '终态不应再有派工动作');
  assert.deepEqual(res.inFlight, []);

  const expectedIds = [
    'inspect', 'reproduce', 'scope', 'design', 'cases',
    'build:ui', 'build:knowledge', 'review', 'standard', 'test',
    'ui-test', 'ai-eval', 'accept',
  ];
  assert.deepEqual(res.tasks.map((t) => t.id).sort(), [...expectedIds].sort());
  assert.equal(trace.length, expectedIds.length, '每个任务应只派工一次');
  assert.equal(new Set(trace.map((a) => a.id)).size, expectedIds.length);
  const byId = new Map(trace.map((a) => [a.id, a]));
  const expectExec = {
    inspect: 'searcher', reproduce: 'runner', scope: 'main', design: 'main', cases: 'main',
    'build:ui': 'coder', 'build:knowledge': 'coder', review: 'searcher',
    standard: 'runner', test: 'runner', 'ui-test': 'main', 'ai-eval': 'runner', accept: 'main',
  };
  const expectRole = {
    inspect: 'dsh-system-architect', reproduce: 'dsh-test-engineer', scope: 'dsh-product-manager',
    design: 'dsh-chief-architect', cases: 'dsh-test-manager',
    'build:ui': 'dsh-frontend-engineer', 'build:knowledge': 'dsh-knowledge-engineer',
    review: 'dsh-code-reviewer', standard: 'dsh-dev-manager', test: 'dsh-test-engineer',
    'ui-test': 'dsh-test-manager', 'ai-eval': 'dsh-ai-evaluator', accept: 'dsh-cto',
  };
  for (const id of expectedIds) {
    const a = byId.get(id);
    assert.ok(a, `应派工 ${id}`);
    assert.equal(a.attempt, ATT(id, 1), `${id} 首次 attempt 应为 R1/${id}/1`);
    assert.equal(a.executor, expectExec[id], `${id} executor`);
    assert.equal(a.role, expectRole[id], `${id} role`);
    if (expectExec[id] === 'main') {
      assert.equal(a.type, 'MAIN', `${id} 应由 MAIN 执行`);
    } else {
      assert.equal(a.type, 'Agent', `${id} 应由 Agent 派工`);
      assert.equal(a.subagent_type, SUBAGENT[expectExec[id]], `${id} subagent_type`);
    }
  }
  const at = (id) => trace.findIndex((a) => a.id === id);
  for (const gate of ['review', 'standard', 'test']) {
    assert.ok(at(gate) > at('build:ui') && at(gate) > at('build:knowledge'), `${gate} 应在全部 build 之后`);
  }
  assert.ok(at('ui-test') > Math.max(at('review'), at('standard'), at('test')));
  assert.ok(at('ai-eval') > at('ui-test'));
  assert.ok(at('accept') > at('ui-test') && at('accept') > at('ai-eval'));
});

test('analyze 只读：仅 inspect→analysis，终态 ANALYZED，无 coder/writer/DELIVER', () => {
  for (const areas of [[], ['knowledge']]) {
    const init = checkShape(drive({ run: RUN, mode: 'analyze', areas, events: [] }));
    assert.deepEqual(init.tasks.map((t) => t.id), ['inspect', 'analysis']);
    const first = dispatchActions(init);
    assert.equal(first.length, 1);
    assert.equal(first[0].type, 'Agent');
    assert.equal(first[0].id, 'inspect');
    assert.equal(first[0].subagent_type, SUBAGENT.searcher);
    assert.ok(!init.actions.some((a) => a.executor === 'coder' || a.executor === 'writer'));
    assert.ok(!init.actions.some((a) => a.subagent_type === SUBAGENT.coder || a.subagent_type === SUBAGENT.writer));

    const events = [START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1')];
    const mid = checkShape(drive({ run: RUN, mode: 'analyze', areas, events }));
    const second = dispatchActions(mid);
    assert.equal(second.length, 1);
    assert.equal(second[0].type, 'MAIN');
    assert.equal(second[0].id, 'analysis');
    assert.equal(second[0].attempt, ATT('analysis', 1));
    events.push(START('analysis', 'main'), DONE('analysis', 'PASS', 'main'));
    const fin = checkShape(drive({ run: RUN, mode: 'analyze', areas, events }));
    assert.equal(fin.state, 'ANALYZED');
    assert.ok(fin.actions.some((a) => a.type === 'ANALYZED'));
    assert.ok(!fin.actions.some((a) => a.type === 'DELIVER'));
    assert.deepEqual(dispatchActions(fin), []);
  }
  rejects({
    run: RUN, mode: 'analyze', areas: [],
    events: [START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'), START('build:ui', 'A2')],
  });
});

test('输入与事件校验：无证据/格式非法/错人/跨run/重复/越序/依赖未就绪一律拒绝', () => {
  const base = (events) => ({ run: RUN, mode: 'feature', areas: ['ui'], events });
  rejects({ mode: 'analyze', areas: [], events: [] });
  rejects({ run: '', mode: 'analyze', areas: [], events: [] });
  rejects({ run: 123, mode: 'analyze', areas: [], events: [] });
  rejects({ run: RUN, mode: 'feature', areas: ['ui'], events: null });

  // START 必须无 evidence；PASS/FAIL/BLOCKED 必须有合法 evidence
  rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('inspect', 1), actor: 'A1', evidence: 'E1' }]));
  rejects(base([{ id: 'inspect', status: 'PASS', attempt: ATT('inspect', 1), actor: 'A1', evidence: 'E1' }])); // 未 START
  rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'PASS', attempt: ATT('inspect', 1), actor: 'A1' }]));
  rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'PASS', attempt: ATT('inspect', 1), actor: 'A1', evidence: '   ' }]));
  rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'PASS', attempt: ATT('inspect', 1), actor: 'A1', evidence: 123 }]));
  for (const evidence of ['E0', 'E-1', 'Ex', 'E', '1']) {
    rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'PASS', attempt: ATT('inspect', 1), actor: 'A1', evidence }]));
  }
  rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'FAIL', attempt: ATT('inspect', 1), actor: 'A1' }]));
  rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'BLOCKED', attempt: ATT('inspect', 1), actor: 'A1' }]));
  rejects(base([{ id: 'inspect', status: 'SKIP', attempt: ATT('inspect', 1), actor: 'A1', evidence: 'E1' }]));

  // actor 类型与绑定：子任务必须 A正整数，main 任务必须 main，PASS 必须同 actor
  for (const actor of ['main', 'A0', 'A-1', 'Ax', 'B1', 'a1']) {
    rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('inspect', 1), actor }]));
  }
  rejects(base([START('inspect', 'A1'), DONE('inspect', 'PASS', 'A2')]));
  const afterInspect = [START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1')];
  rejects(base([...afterInspect, START('scope', 'A1')]));
  rejects(base([...afterInspect, DONE('scope', 'PASS', 'A1')]));
  rejects(base([...afterInspect, START('scope', 'main'), DONE('scope', 'PASS', 'A1')]));

  // attempt：跨 run / 错任务 / 跳号 / 非法序号 / 缺字段
  rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('inspect', 1, 'R2'), actor: 'A1' }]));
  rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('scope', 1), actor: 'A1' }]));
  rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('inspect', 2), actor: 'A1' }]));
  rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('inspect', 0), actor: 'A1' }]));
  rejects(base([{ id: 'inspect', status: 'START', attempt: 'R1/inspect/x', actor: 'A1' }]));
  rejects(base([{ id: 'inspect', status: 'START' }]));
  rejects(base([{ id: 'inspect', status: 'START', attempt: ATT('inspect', 1) }]));

  // 越序/重复/错误节点
  rejects(base([START('scope', 'main')]));
  rejects(base([START('inspect', 'A1'), START('inspect', 'A1')]));
  rejects(base([START('inspect', 'A1'), START('scope', 'main')]));
  rejects(base([START('inspect', 'A1'), { id: 'inspect', status: 'PASS', attempt: ATT('inspect', 2), actor: 'A1', evidence: 'E1' }]));
  rejects(base([START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'), DONE('inspect', 'PASS', 'A1', 1, 'E9')]));
  rejects(base([START('build:api', 'A2')]));
  rejects(base([START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'), START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'A2')]));
});

test('原人返工与迟到旧 review：在途未收齐不可 REOPEN，新 attempt 后旧 attempt 迟到被拒', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const pre = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('build:ui', 'A2'), DONE('build:ui', 'PASS', 'A2'),
    START('review', 'A3'),
  ];
  const inFlight = checkShape(drive({ ...base, events: pre }));
  assert.ok(flightIds(inFlight).includes('review'));

  // 受影响后继 review 仍在途：REOPEN build:ui 必须拒绝
  rejects({
    ...base,
    events: [...pre, { id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main', evidence: nextEv() }],
  });
  // 收齐 review（FAIL）后才可 REOPEN
  const reviewFail = { id: 'review', status: 'FAIL', attempt: ATT('review', 1), actor: 'A3', evidence: nextEv() };
  const afterReviewFail = checkShape(drive({ ...base, events: [...pre, reviewFail] }));
  const judge = afterReviewFail.actions.find((a) => a.type === 'MAIN' && a.id === 'review');
  assert.ok(judge, '验证闸门 FAIL 后应产出 MAIN 判因动作');
  assert.equal(judge.kind, 'judge', '验证闸门判因动作 kind 应为 judge');
  assert.equal(judge.attempt, ATT('review', 1), '判因 attempt 应为最近已完结 attempt');
  const reopenedEvents = [
    ...pre, reviewFail,
    { id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main', evidence: nextEv() },
  ];
  const reopened = checkShape(drive({ ...base, events: reopenedEvents }));
  assert.equal(reopened.state, 'ACTIVE');
  const rework = dispatchActions(reopened).filter((a) => a.id === 'build:ui');
  assert.equal(rework.length, 1, 'REOPEN 后 build:ui 应只重派一次');
  assert.equal(rework[0].type, 'SendMessage', '原人返工应走 SendMessage');
  assert.equal(rework[0].attempt, ATT('build:ui', 2), '历史计数保留，新 attempt 序号递增为 2');
  assert.equal(originalActorOf(rework[0]), 'A2', 'SendMessage 应带原 actor');
  // 重放无重复派遣
  const reopenedAgain = checkShape(drive({ ...base, events: reopenedEvents }));
  assert.deepEqual(
    dispatchActions(reopenedAgain).filter((a) => a.id === 'build:ui'),
    rework,
    '相同台账重放不应产生重复或不同的派遣',
  );

  // 旧 build attempt 不能补 PASS（REOPEN 后换人承接由改派用例覆盖）
  rejects({ ...base, events: [...reopenedEvents, DONE('build:ui', 'PASS', 'A2', 1)] });

  const rebuiltAttempt = rework[0].attempt;
  const rebuilt = [
    ...reopenedEvents,
    { id: 'build:ui', status: 'START', attempt: rebuiltAttempt, actor: 'A2' },
    { id: 'build:ui', status: 'PASS', attempt: rebuiltAttempt, actor: 'A2', evidence: nextEv() },
  ];
  const afterRebuild = checkShape(drive({ ...base, events: rebuilt }));
  const reReview = dispatchActions(afterRebuild).filter((a) => a.id === 'review');
  assert.equal(reReview.length, 1);
  assert.equal(reReview[0].type, 'SendMessage', 'review 返工也应交给原人');
  assert.match(reReview[0].attempt, /^R1\/review\/\d+$/);
  assert.equal(originalActorOf(reReview[0]), 'A3');
  const reviewAttemptNext = reReview[0].attempt;

  const newReviewStarted = [...rebuilt, { id: 'review', status: 'START', attempt: reviewAttemptNext, actor: 'A3' }];
  // 新 review 开工后，旧 review attempt 1 迟到（无论 PASS/重复 FAIL）都拒绝
  rejects({ ...base, events: [...newReviewStarted, DONE('review', 'PASS', 'A3', 1)] });
  rejects({ ...base, events: [...newReviewStarted, reviewFail] });
  // 原 actor 用新 attempt 但复用旧 E 编号（证据编号全程唯一，除 attempt 外不得复用）不得通过
  rejects({
    ...base,
    events: [...newReviewStarted, { id: 'review', status: 'PASS', attempt: reviewAttemptNext, actor: 'A3', evidence: reviewFail.evidence }],
  });
  // 在途 review 重放不重复派遣
  const replayStarted = checkShape(drive({ ...base, events: newReviewStarted }));
  assert.ok(flightIds(replayStarted).includes('review'));
  assert.ok(!dispatchActions(replayStarted).some((a) => a.id === 'review'));

  const finished = [...newReviewStarted, { id: 'review', status: 'PASS', attempt: reviewAttemptNext, actor: 'A3', evidence: nextEv() }];
  const res = checkShape(drive({ ...base, events: finished }));
  assert.equal(res.state, 'ACTIVE');
  assert.deepEqual(res.failed, []);
  assert.ok(dispatchActions(res).some((a) => a.id === 'standard'));
});

test('REOPEN 校验：仅 main、最近已完结 attempt、新证据，清后继但保留历史计数', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const throughBuild = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('build:ui', 'A2'), DONE('build:ui', 'PASS', 'A2'),
  ];
  const buildEv = nextEv();
  const reopenBuild = { id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main', evidence: buildEv };
  rejects({ ...base, events: [...throughBuild, { ...reopenBuild, actor: 'A2', evidence: nextEv() }] });
  rejects({ ...base, events: [...throughBuild, { id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main' }] });
  rejects({ ...base, events: [...throughBuild, { ...reopenBuild, evidence: throughBuild[1].evidence }] }); // 复用旧证据
  rejects({ ...base, events: [...throughBuild, { ...reopenBuild, attempt: ATT('build:ui', 2), evidence: nextEv() }] });
  // 未尝试过的节点不能 REOPEN
  rejects({
    ...base,
    events: [START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
      { id: 'design', status: 'REOPEN', attempt: ATT('design', 1), actor: 'main', evidence: nextEv() }],
  });
  // 已 REOPEN 后同 attempt 重复 REOPEN 拒绝；在途目标也不能 REOPEN
  rejects({ ...base, events: [...throughBuild, reopenBuild, { ...reopenBuild, evidence: nextEv() }] });

  // 有多次已完结 attempt 时，只认最近一次（FAIL 1 → PASS 2，REOPEN 必须带 2）
  const retryScope = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main', 1),
    { id: 'scope', status: 'FAIL', attempt: ATT('scope', 1), actor: 'main', evidence: nextEv() },
    START('scope', 'main', 2), DONE('scope', 'PASS', 'main', 2),
  ];
  rejects({
    ...base,
    events: [...retryScope, { id: 'scope', status: 'REOPEN', attempt: ATT('scope', 1), actor: 'main', evidence: nextEv() }],
  });
  const valid = [...retryScope, { id: 'scope', status: 'REOPEN', attempt: ATT('scope', 2), actor: 'main', evidence: nextEv() }];
  const res = checkShape(drive({ ...base, events: valid }));
  assert.equal(res.state, 'ACTIVE');
  const scopeAction = dispatchActions(res).find((a) => a.id === 'scope');
  assert.ok(scopeAction, 'REOPEN 后 scope 应重新就绪');
  assert.equal(scopeAction.type, 'MAIN');
  assert.equal(scopeAction.attempt, ATT('scope', 3), '历史计数保留，下一次 attempt 应为 3');
});

test('独立分支保留与历史计数：REOPEN build:ui 仅重做 ui 分支，build:api 不重派，原人 SendMessage', () => {
  const areas = ['ui', 'api'];
  const first = completeGraph({ run: RUN, mode: 'feature', areas });
  assert.equal(first.res.state, 'DELIVERABLE');
  const reopen = { id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main', evidence: nextEv() };
  const events = [...first.events, reopen];
  const res = checkShape(drive({ run: RUN, mode: 'feature', areas, events }));
  assert.equal(res.state, 'ACTIVE');
  const pending = dispatchActions(res);
  assert.equal(pending.length, 1, `只应重派 build:ui，实际：${pending.map((a) => a.id).join(',')}`);
  assert.equal(pending[0].id, 'build:ui');
  assert.equal(pending[0].type, 'SendMessage');
  assert.equal(pending[0].attempt, ATT('build:ui', 2));
  assert.equal(originalActorOf(pending[0]), first.actorByTask.get('build:ui'));
  const reopenBuildAttempt = pending[0].attempt;
  for (const id of ['build:api', 'design', 'cases', 'review', 'standard', 'test', 'ui-test', 'accept']) {
    assert.ok(!pending.some((a) => a.id === id), `未受影响或后继节点 ${id} 不应立即重派`);
  }
  // 旧 attempt 不能再次 START
  rejects({ run: RUN, mode: 'feature', areas, events: [...events, START('build:ui', 'A2', 1)] });

  const second = completeGraph({ run: RUN, mode: 'feature', areas, initial: events, actorStart: first.actorSeq });
  assert.equal(second.res.state, 'DELIVERABLE');
  const ids = second.trace.map((a) => a.id);
  assert.ok(!ids.includes('build:api'), '独立分支 build:api 不应重派');
  assert.ok(!ids.includes('design') && !ids.includes('cases'), 'design/cases 不应重派');
  for (const id of ['build:ui', 'review', 'standard', 'test']) {
    const a = second.trace.find((x) => x.id === id);
    assert.ok(a, `重做应包含 ${id}`);
    if (id === 'build:ui') assert.equal(a.attempt, reopenBuildAttempt);
    else assert.match(a.attempt, new RegExp(`^${RUN}/${id}/\\d+$`));
    assert.equal(a.type, 'SendMessage', `${id} 返工应交给原人`);
    assert.equal(originalActorOf(a), first.actorByTask.get(id), `${id} 应带回原 actor`);
  }
  for (const id of ['ui-test', 'accept']) {
    const a = second.trace.find((x) => x.id === id);
    assert.ok(a, `重做应包含 ${id}`);
    assert.equal(a.type, 'MAIN');
    assert.match(a.attempt, new RegExp(`^${RUN}/${id}/\\d+$`));
  }
});

test('REOPEN 后改派：祖先重开后验证节点可由新合格 actor 承接并交付，历史实现者仍不得验自己', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const events = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('build:ui', 'A2'), DONE('build:ui', 'PASS', 'A2'),
    START('review', 'A3'), DONE('review', 'PASS', 'A3'),
    START('standard', 'A4'), DONE('standard', 'PASS', 'A4'),
    START('test', 'A6'), DONE('test', 'PASS', 'A6'),
    START('ui-test', 'main'), DONE('ui-test', 'PASS', 'main'),
    START('accept', 'main'), DONE('accept', 'PASS', 'main'),
  ];
  const pick = (res, id) => {
    const a = dispatchActions(res).find((x) => x.id === id);
    assert.ok(a, `应有 ${id} 的派工动作`);
    return a;
  };
  let res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'DELIVERABLE');

  // B：main 带新证据 REOPEN build:ui 后，新合格 coder A9 可按动作给出的 attempt START 下一轮
  events.push({ id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main', evidence: nextEv() });
  res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'ACTIVE');
  const buildAction = pick(res, 'build:ui');
  assert.equal(buildAction.type, 'SendMessage', '默认仍优先原 actor SendMessage');
  assert.equal(originalActorOf(buildAction), 'A2');
  const buildAttempt = buildAction.attempt;
  events.push(
    { id: 'build:ui', status: 'START', attempt: buildAttempt, actor: 'A9' },
    { id: 'build:ui', status: 'PASS', attempt: buildAttempt, actor: 'A9', evidence: nextEv() },
  );

  // 祖先 REOPEN 后验证节点进入新一轮；E：历史实现者 A2 仍不得承接 review
  res = checkShape(drive({ ...base, events }));
  const reviewAction = pick(res, 'review');
  const standardAction = pick(res, 'standard');
  assert.throws(
    () => drive({ ...base, events: [...events, { id: 'review', status: 'START', attempt: reviewAction.attempt, actor: 'A2' }] }),
    (err) => err instanceof Error && err.message === '历史实现者不得验自己',
  );
  events.push(
    { id: 'review', status: 'START', attempt: reviewAction.attempt, actor: 'A3' },
    { id: 'review', status: 'PASS', attempt: reviewAction.attempt, actor: 'A3', evidence: nextEv() },
    { id: 'standard', status: 'START', attempt: standardAction.attempt, actor: 'A4' },
    { id: 'standard', status: 'PASS', attempt: standardAction.attempt, actor: 'A4', evidence: nextEv() },
  );

  // A：test 第一轮由 A6 完成，祖先 REOPEN 后新一轮可由新 runner A7 承接并 PASS
  res = checkShape(drive({ ...base, events }));
  const testNext = pick(res, 'test');
  assert.equal(testNext.type, 'SendMessage', '动作仍优先交原 actor A6');
  assert.equal(originalActorOf(testNext), 'A6');
  const testAttempt = testNext.attempt;
  events.push({ id: 'test', status: 'START', attempt: testAttempt, actor: 'A7' });
  res = checkShape(drive({ ...base, events }));
  assert.ok(flightIds(res).includes('test'), '新 runner A7 START test 应被接受');
  events.push({ id: 'test', status: 'PASS', attempt: testAttempt, actor: 'A7', evidence: nextEv() });

  // 后续 ui-test → accept 走到交付，attempt 均取动作给出值
  res = checkShape(drive({ ...base, events }));
  const uiTestAction = pick(res, 'ui-test');
  events.push(
    { id: 'ui-test', status: 'START', attempt: uiTestAction.attempt, actor: 'main' },
    { id: 'ui-test', status: 'PASS', attempt: uiTestAction.attempt, actor: 'main', evidence: nextEv() },
  );
  res = checkShape(drive({ ...base, events }));
  const acceptAction = pick(res, 'accept');
  events.push(
    { id: 'accept', status: 'START', attempt: acceptAction.attempt, actor: 'main' },
    { id: 'accept', status: 'PASS', attempt: acceptAction.attempt, actor: 'main', evidence: nextEv() },
  );
  res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'DELIVERABLE');
  assert.ok(res.actions.some((a) => a.type === 'DELIVER'));
});

test('FAIL 未经 REOPEN：换人承接同一节点新 attempt 仍被拒', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const events = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('build:ui', 'A2'),
    { id: 'build:ui', status: 'FAIL', attempt: ATT('build:ui', 1), actor: 'A2', evidence: nextEv() },
  ];
  const res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'FAILED');
  rejects({ ...base, events: [...events, START('build:ui', 'A9', 2)] });
  const sameActor = checkShape(drive({ ...base, events: [...events, START('build:ui', 'A2', 2)] }));
  assert.ok(flightIds(sameActor).includes('build:ui'), '未经 REOPEN 时原 actor 可承接 /2');
});

test('BLOCKED 解除：阻塞时报告 BLOCKED，新 attempt 须先由主控 REOPEN 解除，再接受原 actor /2', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const events = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('design', 'main'),
    { id: 'design', status: 'BLOCKED', attempt: ATT('design', 1), actor: 'main', evidence: nextEv() },
  ];
  let res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'BLOCKED');
  assert.ok(res.blocked.includes('design'));
  assert.ok(!res.failed.includes('design'));
  assert.ok(!res.ready.includes('design'));
  assert.ok(res.actions.some((a) => a.type === 'BLOCKED'), 'BLOCKED 状态应产出 BLOCKED 动作');
  assert.ok(!dispatchActions(res).some((a) => a.id === 'design'), 'BLOCKED 后不应自动重试');
  rejects({ ...base, events: [...events, DONE('design', 'PASS', 'main', 1)] });

  // 未经主控 REOPEN，直接对 BLOCKED 节点 START 新 attempt 必须拒绝
  assert.throws(
    () => drive({ ...base, events: [...events, START('design', 'main', 2)] }),
    (err) => err instanceof Error && err.message === '受阻节点须先由主控解除',
  );

  // main 用新证据 REOPEN 该节点后，原 actor（main）START /2 被接受
  const reopen = { id: 'design', status: 'REOPEN', attempt: ATT('design', 1), actor: 'main', evidence: nextEv() };
  const afterReopen = checkShape(drive({ ...base, events: [...events, reopen] }));
  assert.ok(!afterReopen.blocked.includes('design'), '主控 REOPEN 后阻塞应解除');
  const retry = dispatchActions(afterReopen).find((a) => a.id === 'design');
  assert.ok(retry && retry.type === 'MAIN' && retry.attempt === ATT('design', 2));
  events.push(reopen, START('design', 'main', 2));
  const started = checkShape(drive({ ...base, events }));
  assert.ok(flightIds(started).includes('design'), '原 actor START /2 应被接受');

  events.push(DONE('design', 'PASS', 'main', 2));
  res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'ACTIVE');
  assert.deepEqual(res.blocked, []);
  const build = dispatchActions(res).find((a) => a.id === 'build:ui');
  assert.ok(build && build.type === 'Agent' && build.attempt === ATT('build:ui', 1));
});

test('FAIL 解除：main 节点失败产出 MAIN /2 返工且不派 Agent，新 attempt PASS 清除 failed', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const events = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'FAIL', 'main'),
  ];
  let res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'FAILED');
  assert.ok(res.failed.includes('design'));
  assert.deepEqual(res.blocked, []);
  const retryAction = res.actions.find((a) => a.type === 'MAIN' && a.id === 'design');
  assert.ok(retryAction, 'main 节点 FAIL 后应产出 MAIN 返工动作');
  assert.equal(retryAction.attempt, ATT('design', 2), '返工 attempt 应为 /2');
  assert.equal(retryAction.kind, 'work', 'main 节点 FAIL 返工动作 kind 应为 work');
  assert.ok(!res.actions.some((a) => a.type === 'Agent'), 'main 节点失败不应派 Agent');
  assert.ok(!dispatchActions(res).some((a) => a.id === 'build:ui'), 'design 未过时 build 不应就绪');
  rejects({ ...base, events: [...events, DONE('design', 'PASS', 'main', 1)] });

  events.push(START('design', 'main', 2), DONE('design', 'PASS', 'main', 2));
  res = checkShape(drive({ ...base, events }));
  assert.equal(res.state, 'ACTIVE');
  assert.deepEqual(res.failed, []);
  assert.ok(dispatchActions(res).some((a) => a.id === 'build:ui' && a.attempt === ATT('build:ui', 1)));
  assert.ok(!dispatchActions(res).some((a) => a.id === 'cases'), '已完成的 cases 不应被重派');
});

test('禁止实现者自审：做过 build:ui 的 actor 尝试 START review 被拒且理由为历史实现者不得验自己', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const pre = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('build:ui', 'A2'), DONE('build:ui', 'PASS', 'A2'),
  ];
  assert.throws(
    () => drive({ ...base, events: [...pre, START('review', 'A2')] }),
    (err) => err instanceof Error && err.message === '历史实现者不得验自己',
  );
  // 未参与实现的 actor 可正常开工 review
  const ok = checkShape(drive({ ...base, events: [...pre, START('review', 'A3')] }));
  assert.ok(flightIds(ok).includes('review'));
});

test('WAIT 与恢复重放：等待在途时不重复派工，重放台账结果一致', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const init = checkShape(drive({ ...base, events: [] }));
  const inspectAction = dispatchActions(init).find((a) => a.id === 'inspect');
  assert.ok(inspectAction && inspectAction.type === 'Agent');
  const startedEvents = [START('inspect', 'A1')];
  const waiting = checkShape(drive({ ...base, events: startedEvents }));
  assert.ok(flightIds(waiting).includes('inspect'));
  assert.ok(waiting.actions.some((a) => a.type === 'WAIT'), '等待在途时应有 WAIT 动作');
  assert.ok(!dispatchActions(waiting).some((a) => a.id === 'inspect'), '已 START 的任务不应再派工');

  const passedEvents = [...startedEvents, DONE('inspect', 'PASS', 'A1')];
  const next = checkShape(drive({ ...base, events: passedEvents }));
  const scopeAction = dispatchActions(next).find((a) => a.id === 'scope');
  assert.ok(scopeAction && scopeAction.type === 'MAIN');
  assert.equal(scopeAction.kind, 'work', '就绪 main 节点动作 kind 应为 work');
  // 重放不重复派遣已完成的 inspect
  assert.ok(!dispatchActions(next).some((a) => a.id === 'inspect'));

  const inFlightEvents = [...passedEvents, START('scope', 'main')];
  const again = checkShape(drive({ ...base, events: inFlightEvents }));
  assert.ok(flightIds(again).includes('scope'));
  assert.ok(again.actions.some((a) => a.type === 'WAIT'));
  const replay = checkShape(drive({ ...base, events: inFlightEvents }));
  assert.deepEqual(replay.actions, again.actions, '相同台账重放动作应一致');
  assert.deepEqual(dispatchActions(replay), [], '在途等待时不应有派工动作');
});

test('重开上游不得误解锁：受影响在途未收齐拒绝；验证层 BLOCKED 时上游 REOPEN 必须拒绝，主控先 REOPEN 阻塞节点后才可重开', () => {
  const base = { run: RUN, mode: 'feature', areas: ['ui'] };
  const events = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
    START('build:ui', 'A2'), DONE('build:ui', 'PASS', 'A2'),
    START('review', 'A3'), DONE('review', 'FAIL', 'A3'),
    START('standard', 'A4'),
    START('test', 'A5'),
    { id: 'test', status: 'BLOCKED', attempt: ATT('test', 1), actor: 'A5', evidence: nextEv() },
  ];
  const mkReopen = () => ({ id: 'build:ui', status: 'REOPEN', attempt: ATT('build:ui', 1), actor: 'main', evidence: nextEv() });
  const state = checkShape(drive({ ...base, events }));
  assert.ok(flightIds(state).includes('standard'));
  assert.ok(state.failed.includes('review'));
  assert.ok(state.blocked.includes('test'));

  // review FAIL、standard 在途、test BLOCKED：standard 未收齐，REOPEN 必须拒绝
  rejects({ ...base, events: [...events, mkReopen()] });

  const settled = [...events, DONE('standard', 'PASS', 'A4', 1)];
  const afterSettle = checkShape(drive({ ...base, events: settled }));
  assert.ok(afterSettle.failed.includes('review'));
  assert.ok(afterSettle.blocked.includes('test'));
  assert.ok(!flightIds(afterSettle).includes('standard'));

  // standard 已收齐，但 test 仍 BLOCKED（验证层）：REOPEN 上游必须拒绝且说明原因
  assert.throws(
    () => drive({ ...base, events: [...settled, mkReopen()] }),
    (err) => err instanceof Error && err.message.includes('受阻下游须先由主控明确解除'),
  );

  // 主控必须先用新证据 REOPEN 已阻塞的 test，才能解除该阻塞锁
  const testReopen = { id: 'test', status: 'REOPEN', attempt: ATT('test', 1), actor: 'main', evidence: nextEv() };
  const afterTestReopen = checkShape(drive({ ...base, events: [...settled, testReopen] }));
  assert.ok(!afterTestReopen.blocked.includes('test'), '主控 REOPEN 后阻塞应解除');
  const testNext = dispatchActions(afterTestReopen).find((a) => a.id === 'test');
  assert.ok(testNext, '解除阻塞后 test 应重新派工');
  assert.equal(testNext.type, 'SendMessage');
  assert.equal(testNext.attempt, ATT('test', 2), '历史计数保留，新 attempt 为 /2');
  assert.equal(originalActorOf(testNext), 'A5', '返工仍应交给原 actor');

  // 阻塞解除后才允许 REOPEN 上游，且不误解锁或重派未受影响节点
  const unlocked = checkShape(drive({ ...base, events: [...settled, testReopen, mkReopen()] }));
  assert.deepEqual(unlocked.blocked, []);
  const buildNext = dispatchActions(unlocked).find((a) => a.id === 'build:ui');
  assert.ok(buildNext, '上游重开后 build:ui 应重新派工');
  assert.equal(buildNext.type, 'SendMessage');
  assert.equal(buildNext.attempt, ATT('build:ui', 2));
  assert.equal(originalActorOf(buildNext), 'A2');
  assert.ok(!dispatchActions(unlocked).some((a) => a.id === 'test'), '上游重开清后继后不应提前重派 test');
});

test('并行上限含在途且剩余域不饿死：10 域 build 最多并发 8，释放槽位后继续派工', () => {
  const base = { run: RUN, mode: 'feature', areas: ALL_AREAS };
  const events = [
    START('inspect', 'A1'), DONE('inspect', 'PASS', 'A1'),
    START('scope', 'main'), DONE('scope', 'PASS', 'main'),
    START('design', 'main'), DONE('design', 'PASS', 'main'),
    START('cases', 'main'), DONE('cases', 'PASS', 'main'),
  ];
  const active = new Map(); // id -> {attempt, actor}
  const dispatched = new Set();
  const attemptsSeen = new Set();
  let actorSeq = 1;
  let checkedNinth = false;

  for (let round = 0; round < 50; round++) {
    const res = checkShape(drive({ ...base, events }));
    assert.ok(res.inFlight.length <= 8, `在途数不能超过 8，实际 ${res.inFlight.length}`);
    const agents = res.actions.filter((a) => a.type === 'Agent');
    assert.ok(agents.every((a) => a.id.startsWith('build:')), '此阶段只应派工 build');
    assert.ok(active.size + agents.length <= 8, `含在途并发不能超过 8：在途 ${active.size} + 新派 ${agents.length}`);
    for (const a of agents) {
      assert.ok(!dispatched.has(a.id), `不应重复派工 ${a.id}`);
      assert.ok(!attemptsSeen.has(a.attempt), `重复 attempt ${a.attempt}`);
      attemptsSeen.add(a.attempt);
      assert.equal(a.attempt, ATT(a.id, 1));
    }
    if (active.size === 8 && dispatched.size + agents.length < 10 && !agents.length) {
      if (!checkedNinth) {
        const remaining = ALL_AREAS.map((x) => `build:${x}`).find((id) => !dispatched.has(id));
        rejects({ ...base, events: [...events, START(remaining, 'A99', 1)] });
        checkedNinth = true;
      }
    }
    for (const a of agents) {
      const actor = `A${++actorSeq}`;
      events.push({ id: a.id, status: 'START', attempt: a.attempt, actor });
      active.set(a.id, { attempt: a.attempt, actor });
      dispatched.add(a.id);
    }
    if (dispatched.size === 10) break;
    if (!agents.length) {
      assert.ok(active.size > 0, '未全部派完且无新动作时必须有在途任务，不能死锁');
      const [id, info] = active.entries().next().value;
      events.push({ id, status: 'PASS', attempt: info.attempt, actor: info.actor, evidence: nextEv() });
      active.delete(id);
    }
  }
  assert.equal(dispatched.size, 10, `10 个域都应最终被派工，实际 ${dispatched.size}`);
  assert.equal(attemptsSeen.size, 10);
  assert.ok(checkedNinth, '应实际验证过在途满 8 时第 9 个 START 被拒');
  assert.equal(new Set([...dispatched].map((x) => x.slice(6))).size, ALL_AREAS.length);
});

test('CLI --team：合法输入输出 team 结构；非法 JSON/缺 run/旧格式事件/非法 actor 非零退出且不回显哨兵、不降级', () => {
  const runCli = (args, input) => spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8' });
  const valid = runCli(['--team'], JSON.stringify({ run: RUN, mode: 'analyze', areas: [], events: [] }));
  assert.equal(valid.status, 0, `合法 --team 输入应退出 0，stderr: ${valid.stderr}`);
  const parsed = checkShape(JSON.parse(valid.stdout));
  assert.equal(parsed.state, 'ACTIVE');
  assert.ok(parsed.actions.some((a) => a.type === 'Agent' && a.id === 'inspect'));
  assert.ok(Array.isArray(parsed.inFlight));

  const SENT = 'SENTINEL-TEAM-LEAK-5d1c';
  const badJson = runCli(['--team'], `{"run":"${RUN}","mode":"analyze","areas":[],"note":"${SENT}"`);
  assert.notEqual(badJson.status, 0, '非法 JSON 应非零退出');
  assert.equal(badJson.stdout.trim(), '');
  assert.ok(!badJson.stdout.includes(SENT) && !badJson.stderr.includes(SENT), '错误输出不应回显哨兵');

  // 旧 flow 合法但 team 缺 run：--team 必须严格拒绝，不得降级旧调度
  const noRun = runCli(['--team'], JSON.stringify({ mode: 'analyze', areas: [], events: [] }));
  assert.notEqual(noRun.status, 0, '--team 缺 run 应拒绝，不能降级为旧 flow');
  assert.equal(noRun.stdout.trim(), '');

  // 旧 flow 会接受的 PASS 事件（无 attempt/actor）：--team 必须拒绝且不回显哨兵
  const legacyEvent = runCli(['--team'], JSON.stringify({
    run: RUN, mode: 'analyze', areas: [],
    events: [{ id: 'inspect', status: 'PASS', evidence: 'E1', attempt: SENT }],
  }));
  assert.notEqual(legacyEvent.status, 0, '--team 不应接受缺少 START/actor 的旧格式事件');
  assert.equal(legacyEvent.stdout.trim(), '');
  assert.ok(!legacyEvent.stdout.includes(SENT) && !legacyEvent.stderr.includes(SENT));

  // 非法 actor 带哨兵：非零退出且不回显
  const badActor = runCli(['--team'], JSON.stringify({
    run: RUN, mode: 'feature', areas: ['ui'],
    events: [{ id: 'inspect', status: 'START', attempt: ATT('inspect', 1), actor: SENT }],
  }));
  assert.notEqual(badActor.status, 0);
  assert.equal(badActor.stdout.trim(), '');
  assert.ok(!badActor.stdout.includes(SENT) && !badActor.stderr.includes(SENT));

  // 未知参数不得被静默忽略而走 legacy
  const unknownArg = runCli(['--bogus'], JSON.stringify({ mode: 'analyze', areas: [], events: [] }));
  assert.notEqual(unknownArg.status, 0, '未知参数必须非零退出，不能静默走旧 flow');
  assert.equal(unknownArg.stdout.trim(), '');

  // 不带 --team 的旧入口保持可用
  const legacy = runCli([], JSON.stringify({ mode: 'analyze', areas: [], events: [] }));
  assert.equal(legacy.status, 0, `旧 flow 入口应仍可用，stderr: ${legacy.stderr}`);
  assert.equal(JSON.parse(legacy.stdout).state, 'ACTIVE');
});
