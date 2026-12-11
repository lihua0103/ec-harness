import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseRuns, type DiagnosisRun } from '../src/api-data/usage-diagnosis.js';

const run = (patch: Partial<DiagnosisRun> = {}): DiagnosisRun => ({
  runId: 'run-1',
  workId: 'work-1',
  state: 'SUCCEEDED',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

const projects = new Map([['work-1', 'project-b'], ['work-2', 'project-a']]);
const roles = new Map([['run-1', 'role-b'], ['run-2', 'role-a']]);
const fixedNow = '2026-01-02T00:00:00.000Z';

const projectOf = (workId: string): string | undefined => projects.get(workId);
const roleOf = (item: DiagnosisRun): string | undefined => roles.get(item.runId);

test('empty input yields empty dimensions and no failures', () => {
  assert.deepEqual(diagnoseRuns({ runs: [], projectOf, roleOf, now: fixedNow }), {
    generatedAt: fixedNow,
    byState: [],
    byRole: [],
    byProject: [],
    recentFailures: [],
  });
});

test('each dimension counts by key and sorts ascending', () => {
  const diagnosis = diagnoseRuns({
    runs: [
      run({ runId: 'run-1', workId: 'work-1', state: 'FAILED' }),
      run({ runId: 'run-2', workId: 'work-2', state: 'SUCCEEDED' }),
      run({ runId: 'run-3', workId: 'work-2', state: 'FAILED' }),
      run({ runId: 'run-4', workId: 'work-unknown', state: 'FAILED' }),
    ],
    projectOf,
    roleOf,
    now: fixedNow,
  });

  assert.equal(diagnosis.generatedAt, fixedNow);
  assert.deepEqual(diagnosis.byState, [
    { key: 'FAILED', count: 3 },
    { key: 'SUCCEEDED', count: 1 },
  ]);
  // run-3 / run-4 没有角色归属，如实不计入角色维度。
  assert.deepEqual(diagnosis.byRole, [{ key: 'role-a', count: 1 }, { key: 'role-b', count: 1 }]);
  // work-unknown 查不到项目，如实不计入项目维度。
  assert.deepEqual(diagnosis.byProject, [
    { key: 'project-a', count: 2 },
    { key: 'project-b', count: 1 },
  ]);
});

test('recent failures list only coded runs, newest first, capped at 20', () => {
  const runs: DiagnosisRun[] = [];
  for (let index = 0; index < 25; index += 1) {
    runs.push(run({
      runId: `run-${String(index).padStart(2, '0')}`,
      state: 'FAILED',
      updatedAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
      failureCode: `E${index}`,
    }));
  }
  runs.push(run({ runId: 'run-no-code', state: 'SUCCEEDED', failureCode: null }));

  const diagnosis = diagnoseRuns({ runs, projectOf, roleOf, now: fixedNow });
  assert.equal(diagnosis.recentFailures.length, 20);
  assert.deepEqual(diagnosis.recentFailures[0], {
    runId: 'run-24', at: '2026-01-01T00:00:24.000Z', code: 'E24',
  });
  assert.deepEqual(diagnosis.recentFailures[19], {
    runId: 'run-05', at: '2026-01-01T00:00:05.000Z', code: 'E5',
  });
  assert.equal(diagnosis.recentFailures.some((entry) => entry.runId === 'run-no-code'), false);
});

test('failures at the same instant keep a stable run id order', () => {
  const diagnosis = diagnoseRuns({
    runs: [
      run({ runId: 'run-b', state: 'FAILED', failureCode: 'E1' }),
      run({ runId: 'run-a', state: 'FAILED', failureCode: 'E2' }),
    ],
    projectOf,
    roleOf,
    now: fixedNow,
  });
  assert.deepEqual(diagnosis.recentFailures.map((entry) => entry.runId), ['run-a', 'run-b']);
});

test('recentFailures 只收当前 FAILED 的 Run：失败后重跑成功的不再列入', () => {
  const diagnosis = diagnoseRuns({
    runs: [
      run({ runId: 'run-still-failed', state: 'FAILED', failureCode: 'E1', updatedAt: '2026-01-01T00:00:03.000Z' }),
      run({ runId: 'run-retried-ok', state: 'SUCCEEDED', failureCode: 'E1', updatedAt: '2026-01-01T00:00:02.000Z' }),
      run({ runId: 'run-running', state: 'RUNNING', failureCode: 'E1', updatedAt: '2026-01-01T00:00:01.000Z' }),
    ],
    projectOf,
    roleOf,
    now: fixedNow,
  });
  // 时间取最后更新时刻，且只有 FAILED 的 Run 进入最近失败。
  assert.deepEqual(diagnosis.recentFailures, [
    { runId: 'run-still-failed', at: '2026-01-01T00:00:03.000Z', code: 'E1' },
  ]);
  // 状态维度仍如实计数三种状态。
  assert.deepEqual(diagnosis.byState, [
    { key: 'FAILED', count: 1 },
    { key: 'RUNNING', count: 1 },
    { key: 'SUCCEEDED', count: 1 },
  ]);
});
