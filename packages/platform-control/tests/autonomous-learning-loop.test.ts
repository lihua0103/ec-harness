// 平台级自主编排学习闭环：状态机按调度拍推进（生成→评分→学习→激活→下一轮），
// 持久化在 task_state 表、每步审计、停止条件（达标/最大轮次/失败/人工停止）、任务幂等。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformStore } from '../src/store.js';
import {
  createAutonomousLearningLoopRunner,
  learningLoopStateOf,
  listLearningLoopStates,
  resumeLearningLoopState,
  saveLearningLoopState,
  type AutonomousLearningLoopConfig,
  type LearningLoopWorkPort,
} from '../src/learning/autonomous-learning-loop.js';
import { endorsementsOf } from '../src/learning/autonomous-loop-activator.js';

const config = (overrides: Partial<AutonomousLearningLoopConfig> = {}): AutonomousLearningLoopConfig => ({
  loopId: 'loop-dvp-test',
  projectId: 'proj-1',
  appId: 'ec.dvp',
  appVersion: '0.0.1',
  generationScenarioId: 'dvp.produce',
  learningScenarioId: 'dvp.distill',
  targetOverallRatio: 0.8,
  maxRounds: 2,
  context: { projectName: 'SYN', generatedPath: 'C:/syn/out.xlsx', baselinePath: 'C:/syn/base.xlsx' },
  generationGoalTemplate: '生成 {{projectName}} 第 {{round}} 轮 DVP 到 {{generatedPath}}',
  learningGoalTemplate: '对 {{projectName}} 第 {{round}} 轮做对照学习，基线 {{baselinePath}}',
  activator: { candidatesPathTemplate: 'C:/syn/candidates-{{round}}.json', activationPathTemplate: 'C:/syn/activation-{{round}}.json' },
  ...overrides,
});

const makeDb = () => {
  const store = new PlatformStore(':memory:');
  return store;
};

interface FakeWorkState {
  works: Array<{ workId: string; title: string; goal: string; scenario: string; formation: string; steps: Array<{ stepId: string; roleId: string; state: string; runId?: string }> }>;
  calls: number;
}

const makePorts = (): { port: LearningLoopWorkPort; state: FakeWorkState } => {
  const state: FakeWorkState = { works: [], calls: 0 };
  let seq = 0;
  return {
    state,
    port: {
      async createWork(input, _key, cfg) {
        seq += 1;
        const workId = `work-${seq}`;
        state.works.push({ workId, title: input.title, goal: input.goal, scenario: '', formation: '', steps: [] });
        void cfg;
        return { workId };
      },
      async startFormation(workId, scenarioId, _cfg) {
        const work = state.works.find((item) => item.workId === workId)!;
        work.scenario = scenarioId;
        work.steps = scenarioId === 'dvp.produce'
          ? [{ stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'PENDING', runId: `run-${workId}` }]
          : [
              { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'PENDING', runId: `run-${workId}` },
              { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: `rev-${workId}` },
            ];
        return { formationId: `form-${workId}`, steps: work.steps };
      },
      async getFormation(workId, _cfg) {
        const work = state.works.find((item) => item.workId === workId);
        if (!work || !work.formation) {
          if (work) work.formation = `form-${workId}`;
        }
        return work ? { formationId: work.formation, steps: work.steps } : undefined;
      },
    },
  };
};

const completeAll = (state: FakeWorkState) => {
  for (const work of state.works) for (const step of work.steps) step.state = 'DONE';
};

test('loop advances generation -> scoring -> learning -> activation -> next round and stops at target', async () => {
  const store = makeDb();
  try {
    const { port, state } = makePorts();
    const audits: Array<{ action: string; details: Record<string, unknown> }> = [];
    let scoreCalls = 0;
    const runner = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config()],
      principal: { actorId: 'operator:test' },
      work: port,
      scorerFor: () => ({
        async score() {
          scoreCalls += 1;
          return { overallRatio: scoreCalls === 1 ? 0.6 : 0.85, metrics: { round: scoreCalls } };
        },
      }),
      activatorFor: () => ({
        async activate() { return { candidates: 2, activated: 1, withheld: 1 }; },
      }),
      reviewJudgmentOf: (runId) => ({ roles: [{ id: 'clinical.qc', claims: [{ claim: `[ENDORSE] k1@1 ok ${runId}` }] }] }),
      audit: (actorId, action, target, details) => audits.push({ action, details }),
    });

    // tick 1: PLANNED -> GENERATING (work+formation created)
    await runner.tick();
    let s = learningLoopStateOf(store.db, config().loopId)!;
    assert.equal(s.phase, 'GENERATING');
    assert.equal(state.works.length, 1);
    assert.match(state.works[0]!.goal, /第 1 轮 DVP/);
    // 再 tick 未终态：保持 GENERATING 不重复建工作
    const before = s.revision;
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, config().loopId)!.revision, before);
    assert.equal(state.works.length, 1);

    // 完成生成 → SCORING
    completeAll(state);
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, config().loopId)!.phase, 'SCORING');
    // SCORING -> LEARNING（评分 0.6 未达标）→ 下一拍创建学习工作
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, config().loopId)!.phase, 'LEARNING');
    await runner.tick();
    s = learningLoopStateOf(store.db, config().loopId)!;
    assert.equal(s.phase, 'LEARNING');
    assert.equal(state.works.length, 2);
    assert.equal(state.works[1]!.scenario, 'dvp.distill');
    assert.equal(s.rounds[0]?.score?.overallRatio, 0.6);
    // LEARNING 未终态不推进
    const beforeLearn = s.revision;
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, config().loopId)!.revision, beforeLearn);
    // 学习终态 → ACTIVATING
    completeAll(state);
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, config().loopId)!.phase, 'ACTIVATING');
    // ACTIVATING -> next round PLANNED
    await runner.tick();
    s = learningLoopStateOf(store.db, config().loopId)!;
    assert.equal(s.phase, 'PLANNED');
    assert.equal(s.currentRound, 2);
    assert.equal(s.rounds[0]?.activation?.activated, 1);

    // 第 2 轮：驱动至终态（达标 → COMPLETED）
    for (let i = 0; i < 20; i += 1) {
      s = learningLoopStateOf(store.db, config().loopId)!;
      if (s.phase === 'COMPLETED' || s.phase === 'FAILED' || s.phase === 'STOPPED') break;
      if (s.phase === 'GENERATING' || s.phase === 'LEARNING') completeAll(state);
      await runner.tick();
    }
    s = learningLoopStateOf(store.db, config().loopId)!;
    assert.equal(s.phase, 'COMPLETED');
    assert.equal(s.stopReason, 'TARGET_REACHED');
    assert.equal(state.works.length, 4);
    // 终态不再推进
    const terminalRevision = s.revision;
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, config().loopId)!.revision, terminalRevision);
    assert.ok(audits.some((entry) => entry.action === 'LEARNING_LOOP_STATE' && entry.details.phase === 'COMPLETED'));
  } finally {
    store.close();
  }
});

test('loop stops at max rounds, on generation failure, on missing scorer, and via manual stop', async () => {
  const store = makeDb();
  try {
    const { port, state } = makePorts();
    const runner = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config({ loopId: 'loop-max', maxRounds: 1, targetOverallRatio: 0.99 })],
      principal: { actorId: 'operator:test' },
      work: port,
      scorerFor: () => ({ async score() { return { overallRatio: 0.5, metrics: {} }; } }),
      activatorFor: () => ({ async activate() { return { candidates: 0, activated: 0, withheld: 0 }; } }),
      audit: () => {},
    });
    for (let i = 0; i < 12; i += 1) {
      await runner.tick();
      const workPhase = learningLoopStateOf(store.db, 'loop-max')!.phase;
      if (workPhase === 'GENERATING' || workPhase === 'LEARNING') completeAll(state);
    }
    const final = learningLoopStateOf(store.db, 'loop-max')!;
    assert.equal(final.phase, 'STOPPED');
    assert.equal(final.stopReason, 'MAX_ROUNDS_REACHED');

    // 生成失败 → FAILED
    const second = makePorts();
    const failRunner = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config({ loopId: 'loop-fail' })],
      principal: { actorId: 'operator:test' },
      work: second.port,
      scorerFor: () => ({ async score() { return { overallRatio: 0.5, metrics: {} }; } }),
      activatorFor: () => undefined,
      audit: () => {},
    });
    await failRunner.tick(); // GENERATING
    for (const work of second.state.works) for (const step of work.steps) step.state = 'FAILED';
    await failRunner.tick();
    const failed = learningLoopStateOf(store.db, 'loop-fail')!;
    assert.equal(failed.phase, 'FAILED');
    assert.match(failed.failureCode ?? '', /GENERATION_FAILED/);

    // 缺评分器 → FAILED
    const third = makePorts();
    const noScorer = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config({ loopId: 'loop-noscorer' })],
      principal: { actorId: 'operator:test' },
      work: third.port,
      scorerFor: () => undefined,
      activatorFor: () => undefined,
      audit: () => {},
    });
    await noScorer.tick();
    completeAll(third.state);
    await noScorer.tick(); // SCORING
    await noScorer.tick(); // FAILED
    assert.equal(learningLoopStateOf(store.db, 'loop-noscorer')!.failureCode, 'SCORER_UNAVAILABLE');

    // 人工停止
    const fourth = makePorts();
    const stoppable = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config({ loopId: 'loop-stop' })],
      principal: { actorId: 'operator:test' },
      work: fourth.port,
      scorerFor: () => undefined,
      activatorFor: () => undefined,
      audit: () => {},
    });
    await stoppable.tick();
    const stopped = stoppable.stop('loop-stop', 'operator-stop');
    assert.equal(stopped?.phase, 'STOPPED');
    assert.equal(stopped?.stopReason, 'operator-stop');
    assert.equal(listLearningLoopStates(store.db).some((item) => item.loopId === 'loop-stop'), true);
  } finally {
    store.close();
  }
});

test('activation endorsements only accept [ENDORSE] marked claims and keep concerns separate', () => {
  const set = endorsementsOf({
    document: {
      protocol: 'clinical-role-judgment/1',
      roles: [
        { id: 'clinical.qc', version: '2.0.0', claims: [
          { claim: '[ENDORSE] kid.one@2 合理且可迁移' },
          { claim: '[CONCERN] kid.two@1 依据不足' },
          { claim: '[OBJECT] kid.three@1 与标准冲突' },
        ] },
      ],
    },
  });
  assert.equal(set.endorsed.has('kid.one@2'), true);
  assert.equal(set.endorsed.has('kid.two@1'), false);
  assert.equal(set.concerns.get('kid.two@1'), 'CONCERN');
  assert.equal(set.concerns.get('kid.three@1'), 'OBJECT');
  assert.deepEqual(set.reviewerRoleIds, ['clinical.qc']);
});

test('activation notReady keeps ACTIVATING without advancing revision', async () => {
  const store = makeDb();
  try {
    const { port, state } = makePorts();
    let ready = false;
    const runner = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config({ loopId: 'loop-notready' })],
      principal: { actorId: 'operator:test' },
      work: port,
      scorerFor: () => ({ async score() { return { overallRatio: 0.5, metrics: {} }; } }),
      activatorFor: () => ({
        async activate() {
          return ready
            ? { candidates: 1, activated: 1, withheld: 0 }
            : { candidates: 1, activated: 0, withheld: 0, notReady: true };
        },
      }),
      reviewJudgmentOf: () => ({ roles: [{ id: 'clinical.qc', claims: [{ claim: '[ENDORSE] k@1 ok' }] }] }),
      audit: () => {},
    });
    for (let i = 0; i < 12; i += 1) {
      await runner.tick();
      const phase = learningLoopStateOf(store.db, 'loop-notready')!.phase;
      if (phase === 'GENERATING' || phase === 'LEARNING') completeAll(state);
      if (phase === 'ACTIVATING') break;
    }
    const atActivating = learningLoopStateOf(store.db, 'loop-notready')!;
    assert.equal(atActivating.phase, 'ACTIVATING');
    const before = atActivating.revision;
    await runner.tick();
    assert.equal(learningLoopStateOf(store.db, 'loop-notready')!.revision, before);
    assert.equal(learningLoopStateOf(store.db, 'loop-notready')!.phase, 'ACTIVATING');
    ready = true;
    await runner.tick();
    const after = learningLoopStateOf(store.db, 'loop-notready')!;
    assert.equal(after.phase, 'PLANNED');
    assert.equal(after.currentRound, 2);
    assert.equal(after.rounds[0]?.activation?.activated, 1);
  } finally {
    store.close();
  }
});

test('activation failure records failedPhase and resume returns to ACTIVATING; legacy state infers phase from rounds', async () => {
  const store = makeDb();
  try {
    const { port, state } = makePorts();
    let mode: 'fail' | 'ok' = 'fail';
    const runner = createAutonomousLearningLoopRunner({
      db: store.db,
      loops: [config({ loopId: 'loop-resume' })],
      principal: { actorId: 'operator:test' },
      work: port,
      scorerFor: () => ({ async score() { return { overallRatio: 0.6, metrics: {} }; } }),
      activatorFor: () => ({
        async activate() {
          return mode === 'fail'
            ? { candidates: 2, activated: 0, withheld: 0, failureCode: 'ACTIVATION_FAILED' }
            : { candidates: 2, activated: 2, withheld: 0 };
        },
      }),
      reviewJudgmentOf: () => ({ roles: [{ id: 'clinical.qc', claims: [{ claim: '[ENDORSE] k@1 ok' }] }] }),
      audit: () => {},
    });
    for (let i = 0; i < 15; i += 1) {
      await runner.tick();
      const phase = learningLoopStateOf(store.db, 'loop-resume')!.phase;
      if (phase === 'GENERATING' || phase === 'LEARNING') completeAll(state);
      if (phase === 'FAILED') break;
    }
    const failed = learningLoopStateOf(store.db, 'loop-resume')!;
    assert.equal(failed.phase, 'FAILED');
    assert.equal(failed.failureCode, 'ACTIVATION_FAILED');
    assert.equal(failed.failedPhase, 'ACTIVATING');

    // 旧状态（无 failedPhase）按轮次记录推断为 ACTIVATING
    const { stopReason: _s, failureCode: _f, failedPhase: _p, revision: _r, updatedAt: _u, schema: _sc, ...legacy } = failed;
    saveLearningLoopState(store.db, { ...legacy, phase: 'FAILED', failureCode: 'ACTIVATION_FAILED', stopReason: 'ACTIVATION_FAILED' }, 'FAILED', new Date(Date.now() + 1000).toISOString());
    const resumedLegacy = resumeLearningLoopState(store.db, 'loop-resume', 'operator resume', new Date(Date.now() + 2000).toISOString())!;
    assert.equal(resumedLegacy.phase, 'ACTIVATING');
    assert.equal(resumedLegacy.failureCode, undefined);
    assert.equal(resumedLegacy.stopReason, undefined);
    assert.equal(resumedLegacy.rounds[0]?.learningDoneAt !== undefined, true);

    mode = 'ok';
    await runner.tick();
    const next = learningLoopStateOf(store.db, 'loop-resume')!;
    assert.equal(next.phase, 'PLANNED');
    assert.equal(next.currentRound, 2);
    assert.equal(next.rounds[0]?.activation?.activated, 2);
    // COMPLETED/PLANNED 不可被 resume 改写
    const unchanged = resumeLearningLoopState(store.db, 'loop-resume', 'noop', new Date(Date.now() + 3000).toISOString())!;
    assert.equal(unchanged.phase, 'PLANNED');
    assert.equal(unchanged.revision, next.revision);
  } finally {
    store.close();
  }
});
